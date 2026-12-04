<?php

use App\Models\Room;
use Illuminate\Contracts\View\View;
use Illuminate\Support\Facades\Route;

Route::get('/', function (): View {
    return view('landing');
});

Route::get('/r/{uuid}', function (string $uuid): View {
    abort_unless(Room::whereKey($uuid)->exists(), 404);

    return view('room', ['uuid' => $uuid]);
})->where('uuid', '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}');
