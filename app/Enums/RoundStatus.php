<?php

namespace App\Enums;

enum RoundStatus: string
{
    /** The host uploaded the photo and target; the round has not started. */
    case SETUP = 'setup';

    case PLAYING = 'playing';

    /** Revealed and scored. */
    case FINISHED = 'finished';
}
