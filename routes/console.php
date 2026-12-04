<?php

use Illuminate\Support\Facades\Schedule;

// Safety net for the per-round time limit: reveal any round whose clock ran out.
// (The client also triggers reveal at countdown 0 for snappier UX.)
Schedule::command('vacantastic:reveal-expired')->everyThirtySeconds();

// Storage hygiene: drop photo uploads of outdated rounds (finished or
// unlimited, older than a week) once a day.
Schedule::command('vacantastic:cleanup-photos')->daily();
