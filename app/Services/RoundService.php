<?php

namespace App\Services;

use App\Enums\RoundStatus;
use App\Events\RoomUpdated;
use App\Events\RoundFinished;
use App\Events\RoundGuessPlaced;
use App\Events\RoundGuessSubmitted;
use App\Events\RoundStarted;
use App\Models\Guess;
use App\Models\Player;
use App\Models\Round;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Symfony\Component\HttpKernel\Exception\HttpException;

class RoundService
{
    public function __construct(protected GeoService $geoService) {}

    /**
     * Start a round from the setup state. No-op unless the round is in setup.
     */
    public function startRound(Round $round): void
    {
        if ($round->status !== RoundStatus::SETUP) {
            return;
        }

        $round->status = RoundStatus::PLAYING;
        $round->started_at = now();
        $duration = $round->effectiveDuration();
        $round->ends_at = $duration > 0 ? now()->addSeconds($duration) : null;
        $round->save();

        broadcast(new RoundStarted($round));
        broadcast(new RoomUpdated($round->room));
    }

    /**
     * Record (or update) a player's single guess for the round.
     * Reveals the round as soon as every player has submitted.
     */
    public function submitGuess(Round $round, Player $player, float $lat, float $lng): Guess
    {
        if ($round->status !== RoundStatus::PLAYING) {
            throw new HttpException(409, 'This round is not accepting guesses.');
        }

        // The host chose the location, so they don't compete.
        if ($player->is_host) {
            throw new HttpException(403, 'The host set the location and does not guess.');
        }

        $guess = $round->guesses()->updateOrCreate(
            ['player_id' => $player->id],
            [
                'lat' => $lat,
                'lng' => $lng,
                'submitted_at' => now(),
            ],
        );

        broadcast(new RoundGuessSubmitted($round));
        broadcast(new RoundGuessPlaced($round, $guess));

        // Reveal once every non-host player has submitted (the host never does).
        $guesserCount = $round->room->players()->where('is_host', false)->count();
        if ($guesserCount > 0 && $round->guesses()->count() >= $guesserCount) {
            $this->revealRound($round);
        }

        return $guess;
    }

    /**
     * Reveal the round: score every player, then mark it finished. Idempotent.
     */
    public function revealRound(Round $round): void
    {
        if ($round->status === RoundStatus::FINISHED) {
            return;
        }

        // Players without a guess row score 0 (reflected in Round::results()).
        DB::transaction(function () use ($round): void {
            foreach ($round->guesses as $guess) {
                $this->scoreGuess($round, $guess);
            }

            $round->status = RoundStatus::FINISHED;
            $round->save();
        });

        broadcast(new RoundFinished($round));
        broadcast(new RoomUpdated($round->room));
    }

    protected function scoreGuess(Round $round, Guess $guess): void
    {
        if ($round->target_lat === null || $round->target_lng === null) {
            $guess->distance = null;
            $guess->score = 0;
        } else {
            $distanceMeters = $this->geoService->distanceMeters(
                $round->target_lat,
                $round->target_lng,
                $guess->lat,
                $guess->lng,
            );
            $guess->distance = (int) round($distanceMeters);
            $guess->score = $this->geoService->scoreForDistance($distanceMeters);
        }

        $guess->save();
    }

    /**
     * Reveal every playing round whose time limit has elapsed. Returns the count.
     */
    public function revealExpired(): int
    {
        $expiredRounds = Round::query()
            ->where('status', RoundStatus::PLAYING)
            ->where('ends_at', '<', now())
            ->get();

        foreach ($expiredRounds as $round) {
            $this->revealRound($round);
        }

        return $expiredRounds->count();
    }

    /**
     * Delete the photo uploads of outdated rounds: rounds that are finished
     * (or unlimited, i.e. duration 0) and older than a week. The round row
     * (and its results) is kept — only the upload is removed.
     *
     * Returns the number of photos removed.
     */
    public function cleanupOldPhotos(): int
    {
        $staleRounds = Round::query()
            ->where(fn (Builder $query): Builder => $query
                ->where('status', RoundStatus::FINISHED)
                ->orWhere('duration', 0))
            ->where('created_at', '<', now()->subWeek())
            ->get();

        $removedCount = 0;
        $disk = Storage::disk('local');

        foreach ($staleRounds as $round) {
            if (! $round->photo_path) {
                continue;
            }

            if ($disk->exists($round->photo_path)) {
                $disk->delete($round->photo_path);
            }

            $round->photo_path = null;
            $round->photo_mime = null;
            $round->save();

            $removedCount++;
        }

        return $removedCount;
    }
}
