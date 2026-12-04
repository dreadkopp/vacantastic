<?php

namespace App\Events;

use App\Models\Player;
use App\Models\Room;
use Illuminate\Broadcasting\Channel;
use Illuminate\Broadcasting\InteractsWithSockets;
use Illuminate\Contracts\Broadcasting\ShouldBroadcastNow;
use Illuminate\Foundation\Events\Dispatchable;
use Illuminate\Queue\SerializesModels;

class RoomUpdated implements ShouldBroadcastNow
{
    use Dispatchable, InteractsWithSockets, SerializesModels;

    public function __construct(public Room $room) {}

    public function broadcastOn(): Channel
    {
        return new Channel('room-'.$this->room->uuid);
    }

    public function broadcastAs(): string
    {
        return 'room.updated';
    }

    /**
     * @return array{players: list<array{name: string, isHost: bool, submitted: bool}>, round: ?array{id: int, status: string}}
     */
    public function broadcastWith(): array
    {
        $room = $this->room;
        $round = $room->rounds()->latest('id')->first();
        $submittedPlayerIds = $round ? $round->guesses()->pluck('player_id')->flip()->all() : [];

        return [
            'players' => $room->players()->get()->map(fn (Player $player): array => [
                'name' => $player->name,
                'isHost' => $player->is_host,
                'submitted' => isset($submittedPlayerIds[$player->id]),
            ])->values()->all(),
            // Sanitized: no target/results. The client reloads full state on this signal.
            'round' => $round ? [
                'id' => $round->id,
                'status' => $round->status->value,
            ] : null,
        ];
    }
}
