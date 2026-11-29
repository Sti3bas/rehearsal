<?php

use Illuminate\Broadcasting\BroadcastManager;
use Illuminate\Broadcasting\Broadcasters\PusherBroadcaster;
use Illuminate\Filesystem\Filesystem;
use Orchestra\Testbench\TestCase;
use Sti3bas\Rehearsal\Attempt;
use Sti3bas\Rehearsal\Reverb;
use Sti3bas\Rehearsal\Run;

uses(TestCase::class);

it('binds Reverb without resolving an unused default broadcaster', function () {
    config([
        'broadcasting.default' => 'unused',
        'broadcasting.connections.unused' => ['driver' => 'unused'],
        'rehearsal.reverb.origin' => 'http://127.0.0.1:18080',
    ]);
    $manager = new class($this->app) extends BroadcastManager
    {
        public function pusher(array $config)
        {
            return new stdClass;
        }
    };
    $broadcaster = Mockery::mock(PusherBroadcaster::class);
    $broadcaster->shouldReceive('setPusher')->once();
    $manager->extend('reverb', fn () => $broadcaster);
    $manager->extend('unused', fn () => throw new RuntimeException('Unused broadcaster must not resolve'));
    $this->app->instance(BroadcastManager::class, $manager);

    $run = new Run(bin2hex(random_bytes(12)));
    $run->ensureDirectory();
    $attempt = new Attempt($run, 1, 'test');
    $reverb = new Reverb;
    try {
        $reverb->reset($attempt);
        $reverb->bind($attempt);

        expect($manager->connection())->toBe($broadcaster);
    } finally {
        (new Filesystem)->deleteDirectory($run->path());
    }
});
