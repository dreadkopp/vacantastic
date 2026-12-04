<?php

return [

    /*
    |--------------------------------------------------------------------------
    | Authentication
    |--------------------------------------------------------------------------
    |
    | Vacantastic has no user accounts. Players identify themselves with the
    | per-player token issued when they create or join a room; the guard
    | below is resolved in AppServiceProvider::boot().
    |
    */

    'defaults' => [
        'guard' => 'player-token',
    ],

    'guards' => [
        // Resolves the Player from the same token used by the REST API
        // (X-Player-Token header or `token` query param). Required so the
        // Pusher/Reverb broadcasting-auth endpoint has an authenticated
        // "user" to check for private channels — see routes/channels.php.
        'player-token' => [
            'driver' => 'player-token',
            'provider' => null,
        ],
    ],

];
