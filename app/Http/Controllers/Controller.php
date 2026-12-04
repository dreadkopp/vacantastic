<?php

namespace App\Http\Controllers;

use App\Models\Player;
use Illuminate\Http\Request;

abstract class Controller
{
    /**
     * The player the `player` middleware (EnsurePlayerToken) resolved from the token.
     */
    protected function currentPlayer(Request $request): Player
    {
        return $request->attributes->get('player');
    }
}
