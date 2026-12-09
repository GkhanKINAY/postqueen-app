import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ConfigurationChecker } from './configuration.checker.ts';

// What a self-hosted install is warned about when it starts. Only warned:
// an install that started with these values must keep starting.

const issues = (env: Record<string, string>) => {
  const checker = new ConfigurationChecker();
  checker.cfg = env;
  checker.checkSecrets();
  checker.checkOpenRegistration();
  return checker.getIssues();
};

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

const strong = 'f'.repeat(64);
const reachable: Record<string, string> = {
  FRONTEND_URL: 'https://social.example.com',
  JWT_SECRET: strong,
  ENCRYPTION_KEY: 'e'.repeat(64),
  DISABLE_REGISTRATION: 'true',
};
const without = (key: string) =>
  Object.fromEntries(Object.entries(reachable).filter(([k]) => k !== key));

describe('JWT_SECRET', () => {
  it('is warned about while it is a value PostQueen ships', () => {
    const env = read('../../../../.env.example');
    const compose = read('../../../../docker-compose.yaml');
    const shipped = [
      env.match(/^JWT_SECRET="(.+)"$/m)?.[1],
      compose.match(/^\s+JWT_SECRET: '(.+)'$/m)?.[1],
    ];
    for (const value of shipped) {
      assert.ok(value);
      const [issue] = issues({ ...reachable, JWT_SECRET: value });
      assert.match(issue, /^JWT_SECRET is the example value/);
      // and says how to change it without losing the channels
      assert.match(issue, /PREVIOUS_ENCRYPTION_KEY/);
    }
  });

  it('is warned about when shorter than 32 characters', () => {
    assert.match(
      issues({ ...reachable, JWT_SECRET: 'x'.repeat(31) })[0],
      /^JWT_SECRET is shorter than 32 characters/
    );
    assert.deepEqual(issues({ ...reachable, JWT_SECRET: 'x'.repeat(32) }), []);
  });

  it('is left to the not-set check when missing', () => {
    assert.deepEqual(issues(without('JWT_SECRET')), []);
  });
});

describe('ENCRYPTION_KEY', () => {
  it('is asked for on an install others can reach', () => {
    assert.match(issues(without('ENCRYPTION_KEY'))[0], /^ENCRYPTION_KEY not set/);
  });

  it('is not asked for on this machine, where nobody else is', () => {
    for (const url of [
      'http://localhost:4007',
      'http://127.0.0.1:4200',
      'http://[::1]:4007',
      'http://0.0.0.0:4007',
    ]) {
      assert.deepEqual(
        issues({ ...without('ENCRYPTION_KEY'), FRONTEND_URL: url }),
        []
      );
    }
  });
});

describe('open registration', () => {
  it('is warned about with billing off on an install others can reach', () => {
    for (const open of [{ DISABLE_REGISTRATION: 'false' }, {}]) {
      assert.match(
        issues({ ...without('DISABLE_REGISTRATION'), ...open })[0],
        /^Registration is open and billing is off/
      );
    }
  });

  it('is fine with billing on, which limits what a workspace gets', () => {
    assert.deepEqual(
      issues({
        ...reachable,
        DISABLE_REGISTRATION: 'false',
        STRIPE_PUBLISHABLE_KEY: 'pk',
        STRIPE_SECRET_KEY: 'sk',
      }),
      []
    );
  });

  it('is fine on this machine', () => {
    assert.deepEqual(
      issues({
        ...reachable,
        DISABLE_REGISTRATION: 'false',
        FRONTEND_URL: 'http://localhost:4007',
      }),
      []
    );
  });
});

describe('the boot check', () => {
  it('runs these checks', () => {
    const checker = read('./configuration.checker.ts');
    const check = checker.slice(
      checker.indexOf('  check() {'),
      checker.indexOf('  }', checker.indexOf('  check() {'))
    );
    assert.match(check, /this\.checkSecrets\(\);/);
    assert.match(check, /this\.checkOpenRegistration\(\);/);
  });

  it('only warns, and the backend starts with any issue', () => {
    const main = read('../../../../apps/backend/src/main.ts');
    const fn = main.slice(main.indexOf('function checkConfiguration'));
    assert.match(fn, /Logger\.warn\(issue, 'Configuration issue'\)/);
    assert.doesNotMatch(fn, /process\.exit|throw /);
  });
});
