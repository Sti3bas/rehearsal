<?php

use App\Models\User;
use Illuminate\Support\Facades\Broadcast;

config(['auth.guards.other' => ['driver' => 'session', 'provider' => 'users']]);

Broadcast::channel('users.{id}', fn (User $user, string $id): bool => (string) $user->id === $id);
Broadcast::channel('other.{id}', fn (User $user, string $id): bool => (string) $user->id === $id, ['guards' => ['other']]);
