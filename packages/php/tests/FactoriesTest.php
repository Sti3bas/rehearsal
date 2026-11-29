<?php

use Illuminate\Database\Eloquent\Attributes\UseFactory;
use Illuminate\Database\Eloquent\Factories\Attributes\UseModel;
use Illuminate\Database\Eloquent\Factories\Factory;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\Pivot;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Schema;
use Orchestra\Testbench\TestCase;
use Sti3bas\Rehearsal\Attempt;
use Sti3bas\Rehearsal\Control;
use Sti3bas\Rehearsal\Factories;
use Sti3bas\Rehearsal\Protocol;
use Sti3bas\Rehearsal\Run;
use Sti3bas\Rehearsal\ServiceProvider;

uses(TestCase::class);

beforeEach(function () {
    $this->app->register(ServiceProvider::class);
    CustomFactoryModel::$hookCalls = 0;
    config(['rehearsal.factories' => [
        'model_paths' => [__DIR__],
        'factory_paths' => [__DIR__],
    ]]);
});

it('discovers concrete model factories and standalone factories without running factory code', function () {
    expect(app(Factories::class)->all())->toBe([
        'CustomFactoryModel' => ['model' => CustomFactoryModel::class],
        'ExplicitBindingModel' => ['model' => ExplicitBindingModel::class],
        'StandaloneFactoryModel' => ['model' => StandaloneFactoryModel::class, 'factory' => StandaloneFactory::class],
    ]);
    expect(CustomFactoryModel::$hookCalls)->toBe(0);
});

it('skips standalone mappings that require a custom Laravel resolver without calling it', function () {
    $namespace = 'RehearsalResolverFixtures\\';
    (new ReflectionProperty($this->app, 'namespace'))->setValue($this->app, $namespace);
    class_alias(StandaloneFactoryModel::class, $namespace.'Models\\ResolverMapped');
    expect((new Factories)->all())->toHaveKey('ResolverMapped');

    $calls = 0;
    Factory::guessModelNamesUsing(function () use (&$calls) {
        $calls++;

        return FactorylessModel::class;
    });
    try {
        expect((new Factories)->all())
            ->not->toHaveKey('ResolverMapped')
            ->not->toHaveKey('FactorylessModel')
            ->toHaveKey('StandaloneFactoryModel');
        expect($calls)->toBe(0);
    } finally {
        Factory::flushState();
    }
});

it('merges explicit metadata and aliases and caches discovery once per application', function () {
    config([
        'rehearsal.factories.CustomFactoryModel' => ['states' => ['special' => 'special']],
        'rehearsal.factories.OtherAlias' => ['model' => StandaloneFactoryModel::class],
        'rehearsal.factories.StandaloneFactoryModel' => ['model' => CustomFactoryModel::class],
    ]);
    $entries = app(Factories::class)->all();
    expect($entries)->toBe([
        'CustomFactoryModel' => ['model' => CustomFactoryModel::class, 'states' => ['special' => 'special']],
        'ExplicitBindingModel' => ['model' => ExplicitBindingModel::class],
        'StandaloneFactoryModel' => ['model' => CustomFactoryModel::class],
        'OtherAlias' => ['model' => StandaloneFactoryModel::class, 'factory' => StandaloneFactory::class],
    ]);
    config(['rehearsal.factories.discover' => false]);
    expect(app(Factories::class)->all())->toBe($entries);
});

it('uses only explicit aliases when discovery is disabled', function () {
    $explicit = ['model' => CustomFactoryModel::class];
    config(['rehearsal.factories.discover' => false, 'rehearsal.factories.Kept' => $explicit]);

    expect(app(Factories::class)->all())->toBe(['Kept' => $explicit]);
});

it('chooses the correct factory for an alias outside the model scan paths', function (bool $discover, bool $explicit) {
    config([
        'database.default' => 'factory_test',
        'database.connections.factory_test' => ['driver' => 'sqlite', 'database' => ':memory:'],
        'rehearsal.capability' => bin2hex(random_bytes(32)),
        'rehearsal.factories.discover' => $discover,
        'rehearsal.factories.model_paths' => [],
        'rehearsal.factories.Configured' => ['model' => CustomFactoryModel::class] + ($explicit ? ['factory' => CustomDiscoveryFactory::class] : []),
    ]);
    Schema::create('custom_factory_models', function (Blueprint $table) {
        $table->id();
        $table->string('source');
    });
    $run = new Run(bin2hex(random_bytes(12)));
    $this->app->instance(Run::class, $run);
    $request = Request::create('/_rehearsal/call', 'POST', [
        'name' => 'factory',
        'data' => ['items' => [['model' => 'Configured']]],
    ], server: ['HTTP_X_REHEARSAL_CAPABILITY' => config('rehearsal.capability')]);

    $response = app(Control::class)->call($request, new Attempt($run, 1, 'test'));

    expect($response->getData(true)['data'][0]['source'])->toBe($explicit ? 'standalone' : 'model hook')
        ->and(CustomFactoryModel::$hookCalls)->toBe($explicit ? 0 : 1);
})->with([
    'model hook beats discovered standalone' => [true, false],
    'explicit factory wins with discovery' => [true, true],
    'explicit factory wins without discovery' => [false, true],
]);

it('uses native factory model and create behavior and restores the previous resolver', function (string $state, bool $fails) {
    config([
        'database.default' => 'factory_test',
        'database.connections.factory_test' => ['driver' => 'sqlite', 'database' => ':memory:'],
        'rehearsal.capability' => bin2hex(random_bytes(32)),
        'rehearsal.factories.discover' => false,
        'rehearsal.factories.Configured' => [
            'model' => ExplicitBindingModel::class,
            'factory' => UnboundDiscoveryFactory::class,
            'states' => ['named' => 'named', 'switched' => 'switched'],
        ],
    ]);
    foreach (['explicit_binding_models', 'custom_factory_models'] as $table) {
        Schema::create($table, function (Blueprint $table) {
            $table->id();
            $table->string('source');
        });
    }
    $run = new Run(bin2hex(random_bytes(12)));
    $this->app->instance(Run::class, $run);
    $attributes = ['source' => $fails ? 'throw' : 'override'];
    $request = Request::create('/_rehearsal/call', 'POST', [
        'name' => 'factory',
        'data' => ['items' => [['model' => 'Configured', 'count' => 2, 'states' => [$state], 'attrs' => $attributes]]],
    ], server: ['HTTP_X_REHEARSAL_CAPABILITY' => config('rehearsal.capability')]);

    UnboundDiscoveryFactory::$createCalls = [];
    UnboundDiscoveryFactory::guessModelNamesUsing(fn () => FactorylessModel::class);
    try {
        $create = fn () => app(Control::class)->call($request, new Attempt($run, 1, 'test'));
        if ($fails) {
            expect($create)->toThrow(LogicException::class, 'Factory create failed.');
        } else {
            expect(array_column($create()->getData(true)['data'][0], 'source'))->toBe(['override', 'override']);
        }

        expect(ExplicitBindingModel::query()->count())->toBe(! $fails && $state === 'named' ? 2 : 0)
            ->and(CustomFactoryModel::query()->count())->toBe($state === 'switched' ? 2 : 0)
            ->and(UnboundDiscoveryFactory::new()->modelName())->toBe(FactorylessModel::class);
        if ($state === 'named') {
            expect(UnboundDiscoveryFactory::$createCalls[0] ?? null)->toBe($attributes);
        }
    } finally {
        Factory::flushState();
    }
})->with([
    'passes attributes unchanged to a create override' => ['named', false],
    'preserves the model declared by the factory returned from a state' => ['switched', false],
    'restores the resolver when create throws' => ['named', true],
]);

it('creates a pivot with no primary key column', function () {
    config([
        'database.default' => 'factory_test',
        'database.connections.factory_test' => ['driver' => 'sqlite', 'database' => ':memory:'],
        'rehearsal.capability' => bin2hex(random_bytes(32)),
        'rehearsal.factories' => [
            'discover' => false,
            'Pivot' => ['model' => KeylessFactoryPivot::class, 'factory' => KeylessPivotFactory::class],
        ],
    ]);
    Schema::create('factory_pivot', function (Blueprint $table) {
        $table->integer('left_id');
        $table->integer('right_id');
    });
    $run = new Run(bin2hex(random_bytes(12)));
    $this->app->instance(Run::class, $run);
    $request = Request::create('/_rehearsal/call', 'POST', [
        'name' => 'factory',
        'data' => ['items' => [['model' => 'Pivot']]],
    ], server: ['HTTP_X_REHEARSAL_CAPABILITY' => config('rehearsal.capability')]);

    expect(app(Control::class)->call($request, new Attempt($run, 1, 'test'))->getData(true)['data'])
        ->toBe([['left_id' => 1, 'right_id' => 2]]);
});

it('reuses the managed run snapshot across application boots', function () {
    $run = new Run(bin2hex(random_bytes(12)));
    $this->app->instance(Run::class, $run);
    config(['rehearsal.integrations' => []]);
    try {
        app(Protocol::class)->provision();
        expect(CustomFactoryModel::$hookCalls)->toBe(0);
        config(['rehearsal.factories.model_paths' => [], 'rehearsal.factories.factory_paths' => []]);
        expect((new Factories)->all())->toBe([])
            ->and((new Factories)->all($run))->toHaveKeys(['CustomFactoryModel', 'StandaloneFactoryModel']);
    } finally {
        (new Illuminate\Filesystem\Filesystem)->deleteDirectory($run->path());
    }
});

it('generates the discovered factory types without per-factory configuration', function () {
    $path = sys_get_temp_dir().'/rehearsal-discovered-'.bin2hex(random_bytes(8)).'.d.ts';
    try {
        $this->artisan('rehearsal:types', ['path' => $path])->assertSuccessful();
        expect(CustomFactoryModel::$hookCalls)->toBe(0);
        expect(file_get_contents($path))
            ->toContain('"StandaloneFactoryModel": { "attributes": { "active"?: boolean | null;')
            ->toContain('"model": { "id": number; "active"?: boolean | null; };')
            ->toContain('"modelFilters": { "active"?: boolean | null; "id"?: number; }; "relations": {}; "states": {};')
            ->toContain('"ExplicitBindingModel":', '"named": [];', '"switched": [];')
            ->not->toContain('"FactorylessModel":');
    } finally {
        if (is_file($path)) {
            unlink($path);
        }
    }
});

final class KeylessFactoryPivot extends Pivot
{
    public $timestamps = false;

    protected $table = 'factory_pivot';
}

final class KeylessPivotFactory extends Factory
{
    public function definition(): array
    {
        return ['left_id' => 1, 'right_id' => 2];
    }
}

final class CustomFactoryModel extends Model
{
    use HasFactory;

    public $timestamps = false;

    public static int $hookCalls = 0;

    protected static function newFactory(): CustomDiscoveryFactory
    {
        self::$hookCalls++;

        return CustomDiscoveryFactory::new()->state(['source' => 'model hook']);
    }
}

final class CustomDiscoveryFactory extends Factory
{
    protected $model = CustomFactoryModel::class;

    public function definition(): array
    {
        return ['source' => 'standalone'];
    }
}

final class FactorylessModel extends Model
{
    use HasFactory;
}

abstract class AbstractFactoryModel extends Model
{
    use HasFactory;
}

final class StandaloneFactoryModel extends Model
{
    public $timestamps = false;

    protected $casts = ['active' => 'boolean'];
}

#[UseModel(StandaloneFactoryModel::class)]
final class StandaloneFactory extends Factory
{
    public function __construct()
    {
        throw new LogicException('Discovery must not instantiate a factory.');
    }

    public function definition(): array
    {
        throw new LogicException('Discovery must not evaluate a factory definition.');
    }
}

final class ResolverMappedFactory extends Factory
{
    public function definition(): array
    {
        return [];
    }
}

#[UseFactory(UnboundDiscoveryFactory::class)]
final class ExplicitBindingModel extends Model
{
    use HasFactory;

    public $timestamps = false;
}

final class UnboundDiscoveryFactory extends Factory
{
    public static array $createCalls = [];

    public function definition(): array
    {
        return ['source' => 'factory'];
    }

    public function named(): static
    {
        if ($this->modelName() !== ExplicitBindingModel::class) {
            throw new LogicException('Expected the configured model before applying a state.');
        }

        return $this->state(['source' => 'named']);
    }

    public function switched(): CustomDiscoveryFactory
    {
        return CustomDiscoveryFactory::new();
    }

    public function create($attributes = [], ?Model $parent = null)
    {
        self::$createCalls[] = $attributes;
        if (($attributes['source'] ?? null) === 'throw') {
            throw new LogicException('Factory create failed.');
        }

        return parent::create($attributes, $parent);
    }
}
