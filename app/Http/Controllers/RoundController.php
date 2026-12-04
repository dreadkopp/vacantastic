<?php

namespace App\Http\Controllers;

use App\Enums\RoundStatus;
use App\Events\RoomUpdated;
use App\Events\RoundViewUpdated;
use App\Models\Room;
use App\Models\Round;
use App\Services\RoundService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\Str;
use Symfony\Component\HttpKernel\Exception\HttpException;

class RoundController extends Controller
{
    public function __construct(protected RoundService $roundService) {}

    /**
     * Host uploads a photo + target to create a new round (status: setup).
     */
    public function store(Request $request, string $uuid): JsonResponse
    {
        $room = Room::findOrFail($uuid);

        $validated = $request->validate([
            'photo' => ['required', 'image', 'max:10240'], // 10 MB
            'lat' => ['required', 'numeric', 'between:-90,90'],
            'lng' => ['required', 'numeric', 'between:-180,180'],
            'duration' => ['sometimes', 'integer', 'min:0', 'max:3600'],
        ]);

        $photo = $request->file('photo');
        $photoPath = $photo->storeAs(
            'photos/'.$uuid,
            Str::uuid().'.'.$photo->extension(),
            'local',
        );

        $round = DB::transaction(function () use ($room, $photo, $photoPath, $validated): Round {
            $round = $room->rounds()->create([
                'photo_path' => $photoPath,
                'photo_mime' => $photo->getClientMimeType(),
                'target_lat' => $validated['lat'],
                'target_lng' => $validated['lng'],
                'duration' => $validated['duration'] ?? null,
                'status' => RoundStatus::SETUP,
            ]);

            // Remember this round's time limit as the room's new default, so the
            // next round's host panel starts pre-selected to whatever was just used.
            if (array_key_exists('duration', $validated)) {
                $room->update(['default_duration' => $validated['duration']]);
            }

            return $round;
        });

        broadcast(new RoomUpdated($room));

        return response()->json($round, 201);
    }

    /**
     * Host starts the round.
     */
    public function start(string $uuid, Round $round): JsonResponse
    {
        abort_unless($round->room_uuid === $uuid, 404);

        $this->roundService->startRound($round);

        return response()->json($round->refresh());
    }

    /**
     * Any player submits (or updates) their pin.
     */
    public function guess(Request $request, string $uuid, Round $round): JsonResponse
    {
        abort_unless($round->room_uuid === $uuid, 404);

        $validated = $request->validate([
            'lat' => ['required', 'numeric', 'between:-90,90'],
            'lng' => ['required', 'numeric', 'between:-180,180'],
        ]);

        $this->roundService->submitGuess(
            $round,
            $this->currentPlayer($request),
            (float) $validated['lat'],
            (float) $validated['lng'],
        );

        return response()->json([
            'submitted' => $round->guesses()->count(),
            'total' => $round->room->players()->count(),
        ]);
    }

    /**
     * A player reports where they are currently looking on the map (center + zoom).
     * The host watches these as live circles; regular players never receive them.
     */
    public function view(Request $request, string $uuid, Round $round): JsonResponse
    {
        abort_unless($round->room_uuid === $uuid, 404);

        if ($round->status !== RoundStatus::PLAYING) {
            throw new HttpException(409, 'This round is not playing.');
        }

        $validated = $request->validate([
            'lat' => ['required', 'numeric', 'between:-90,90'],
            'lng' => ['required', 'numeric', 'between:-180,180'],
            'zoom' => ['required', 'integer', 'between:3,20'],
            'widthPx' => ['required', 'integer', 'between:1,4096'],
        ]);

        $player = $this->currentPlayer($request);

        // The client throttles to ~1 report/second; this only guards against a
        // runaway client flooding the host's channel.
        $rateLimitKey = "vacantastic:view:{$player->id}:{$round->id}";
        if (RateLimiter::tooManyAttempts($rateLimitKey, 120)) {
            throw new HttpException(429, 'Too many view updates.');
        }
        RateLimiter::hit($rateLimitKey, 60);

        $view = [
            'lat' => (float) $validated['lat'],
            'lng' => (float) $validated['lng'],
            'zoom' => (int) $validated['zoom'],
            'widthPx' => (int) $validated['widthPx'],
        ];

        // Remember the last known view so a host who refreshes (or re-renders)
        // mid-round can restore the circles. Ephemeral — expires on its own.
        Cache::put("vacantastic:view:{$round->id}:{$player->id}", $view, now()->addMinutes(30));

        broadcast(new RoundViewUpdated(
            $round,
            $player,
            $view['lat'],
            $view['lng'],
            $view['zoom'],
            $view['widthPx'],
        ));

        return response()->json(['ok' => true]);
    }

    /**
     * Any player (or the timer) reveals the round early.
     */
    public function reveal(string $uuid, Round $round): JsonResponse
    {
        abort_unless($round->room_uuid === $uuid, 404);

        $this->roundService->revealRound($round);

        $round->refresh();

        return response()->json([
            'round' => $round,
            'results' => $round->results(),
        ]);
    }
}
