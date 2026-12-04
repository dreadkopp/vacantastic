<?php

namespace App\Http\Controllers;

use App\Enums\RoundStatus;
use App\Events\RoomUpdated;
use App\Models\Guess;
use App\Models\Player;
use App\Models\Room;
use App\Models\Round;
use App\Services\RoundService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

class RoomController extends Controller
{
    /**
     * Create a room and its host. Returns the host's token + share URL.
     */
    public function store(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'name' => ['required', 'string', 'max:32'],
        ]);

        [$room, $host] = DB::transaction(function () use ($validated): array {
            $room = Room::create([
                'uuid' => (string) Str::uuid(),
                'default_duration' => 300,
            ]);

            $host = $room->players()->create([
                'name' => $validated['name'],
                'token' => Str::random(40),
                'is_host' => true,
            ]);

            return [$room, $host];
        });

        broadcast(new RoomUpdated($room));

        return response()->json([
            'uuid' => $room->uuid,
            'token' => $host->token,
            'shareUrl' => url('/r/'.$room->uuid),
        ], 201);
    }

    /**
     * Full game state for the requesting player.
     */
    public function state(Request $request, string $uuid, RoundService $roundService): JsonResponse
    {
        $room = Room::findOrFail($uuid);
        $player = $this->currentPlayer($request);

        $round = $room->rounds()->latest('id')->first();

        // Lazy expiry: reveal a playing round whose clock has run out.
        if ($round && $round->status === RoundStatus::PLAYING && $round->ends_at?->isPast()) {
            $roundService->revealRound($round);
            $round->refresh();
        }

        return response()->json($this->stateJson($room, $round, $player));
    }

    /**
     * Host updates the room's default per-round time limit.
     */
    public function update(Request $request, string $uuid): JsonResponse
    {
        $room = Room::findOrFail($uuid);

        $validated = $request->validate([
            'default_duration' => ['required', 'integer', 'min:30', 'max:3600'],
        ]);

        $room->update($validated);

        return response()->json($room);
    }

    /**
     * Stream the round's private photo to a validated room member.
     */
    public function photo(string $uuid, Round $round): Response
    {
        abort_unless($round->room_uuid === $uuid, 404);
        abort_if(! $round->photo_path, 404);

        $contents = Storage::disk('local')->get($round->photo_path);

        return response($contents, 200, [
            'Content-Type' => $round->photo_mime ?? 'image/jpeg',
            'Content-Disposition' => 'inline',
            'Cache-Control' => 'private, no-store',
        ]);
    }

    /**
     * @return array{room: array{uuid: string, defaultDuration: int}, players: list<array<string, mixed>>, round: ?array<string, mixed>}
     */
    protected function stateJson(Room $room, ?Round $round, Player $player): array
    {
        $submittedPlayerIds = $round
            ? $round->guesses()->pluck('player_id')->flip()->all()
            : [];

        $totalScores = $room->totalScores();

        $players = $room->players()->get()->map(fn (Player $member): array => [
            'id' => $member->id,
            'name' => $member->name,
            'isHost' => $member->is_host,
            'submitted' => isset($submittedPlayerIds[$member->id]),
            'you' => $member->id === $player->id,
            'totalScore' => $totalScores->get($member->id, 0),
        ])->all();

        return [
            'room' => [
                'uuid' => $room->uuid,
                'defaultDuration' => $room->default_duration,
            ],
            'players' => $players,
            'round' => $round ? $this->roundJson($room, $round, $player) : null,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    protected function roundJson(Room $room, Round $round, Player $player): array
    {
        $finished = $round->status === RoundStatus::FINISHED;
        $hostWatchesLiveRound = $player->is_host && $round->status === RoundStatus::PLAYING;
        $myGuess = $round->guesses()->where('player_id', $player->id)->first();

        return [
            'id' => $round->id,
            'status' => $round->status,
            'duration' => $round->effectiveDuration(),
            'endsAt' => $round->ends_at?->toIso8601String(),
            'photoUrl' => $round->photo_path
                ? url("/api/rooms/{$room->uuid}/rounds/{$round->id}/photo?token={$player->token}")
                : null,
            // Target + results are only exposed once the round is finished.
            'target' => $finished
                ? ['lat' => $round->target_lat, 'lng' => $round->target_lng]
                : null,
            'results' => $finished ? $round->results() : null,
            // The host watches the round, so they get the live pin positions.
            // Regular players never receive coordinates (anti-cheat).
            'guesses' => $hostWatchesLiveRound
                ? $round->guesses()->with('player')->get()->map(fn (Guess $guess): array => [
                    'id' => $guess->player_id,
                    'name' => $guess->player->name,
                    'lat' => $guess->lat,
                    'lng' => $guess->lng,
                ])->values()->all()
                : null,
            // Each player's last known map view (center + zoom), so the host's
            // "where are they looking" circles survive a refresh or re-render.
            'views' => $hostWatchesLiveRound
                ? $this->viewsJson($room, $round)
                : null,
            'myGuess' => $myGuess ? ['lat' => $myGuess->lat, 'lng' => $myGuess->lng] : null,
        ];
    }

    /**
     * Each non-host player's last known map view (center + zoom + viewport
     * width), restored from the cache the view endpoint writes to. Players
     * who never reported a view are omitted.
     *
     * @return list<array{playerId: int, name: string, lat: float, lng: float, zoom: int, widthPx: int}>
     */
    protected function viewsJson(Room $room, Round $round): array
    {
        $views = [];

        foreach ($room->players()->where('is_host', false)->get() as $guesser) {
            /** @var array{lat: float, lng: float, zoom: int, widthPx: int}|null $view */
            $view = Cache::get("vacantastic:view:{$round->id}:{$guesser->id}");

            if ($view !== null) {
                $views[] = ['playerId' => $guesser->id, 'name' => $guesser->name] + $view;
            }
        }

        return $views;
    }
}
