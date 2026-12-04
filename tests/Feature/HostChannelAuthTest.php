<?php

namespace Tests\Feature;

use App\Models\Player;
use App\Models\Room;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Symfony\Component\HttpFoundation\Response;
use Tests\TestCase;

class HostChannelAuthTest extends TestCase
{
    use RefreshDatabase;

    protected Room $room;

    protected function setUp(): void
    {
        // Production-like stack: phpunit.xml sets a `null` broadcaster and `array`
        // sessions, but the database session handler asks the default guard
        // (player-token) for the user id on every request.
        $_SERVER['BROADCAST_CONNECTION'] = $_ENV['BROADCAST_CONNECTION'] = 'reverb';
        $_SERVER['SESSION_DRIVER'] = $_ENV['SESSION_DRIVER'] = 'database';

        parent::setUp();

        $this->room = Room::create(['uuid' => (string) Str::uuid(), 'default_duration' => 300]);
    }

    public function test_host_may_subscribe_to_the_host_channel(): void
    {
        $this->authorizeHostChannel($this->createPlayer(isHost: true))->assertOk();
    }

    public function test_guesser_may_not_subscribe_to_the_host_channel(): void
    {
        $this->authorizeHostChannel($this->createPlayer(isHost: false))->assertForbidden();
    }

    protected function tearDown(): void
    {
        parent::tearDown();

        $_SERVER['BROADCAST_CONNECTION'] = $_ENV['BROADCAST_CONNECTION'] = 'null';
        $_SERVER['SESSION_DRIVER'] = $_ENV['SESSION_DRIVER'] = 'array';
    }

    protected function createPlayer(bool $isHost): Player
    {
        return $this->room->players()->create([
            'name' => $isHost ? 'Host' : 'Guest',
            'token' => Str::random(40),
            'is_host' => $isHost,
        ]);
    }

    /**
     * @return TestResponse<Response>
     */
    protected function authorizeHostChannel(Player $player): TestResponse
    {
        return $this->withHeader('X-Player-Token', $player->token)->post('/broadcasting/auth', [
            'socket_id' => '1234.5678',
            'channel_name' => "private-room-{$this->room->uuid}.host",
        ]);
    }
}
