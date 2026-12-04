<?php

namespace App\Models;

use Illuminate\Auth\Authenticatable;
use Illuminate\Contracts\Auth\Authenticatable as AuthenticatableContract;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

/**
 * The authenticated "user" of the `player-token` guard (the app has no accounts).
 */
class Player extends Model implements AuthenticatableContract
{
    use Authenticatable;

    protected $fillable = [
        'room_uuid',
        'name',
        'token',
        'is_host',
    ];

    protected $casts = [
        'is_host' => 'boolean',
    ];

    /**
     * The token is the player's credential; never leak it in serialized output.
     */
    protected $hidden = [
        'token',
    ];

    /** @return BelongsTo<Room, $this> */
    public function room(): BelongsTo
    {
        return $this->belongsTo(Room::class, 'room_uuid', 'uuid');
    }

    /** @return HasMany<Guess, $this> */
    public function guesses(): HasMany
    {
        return $this->hasMany(Guess::class);
    }
}
