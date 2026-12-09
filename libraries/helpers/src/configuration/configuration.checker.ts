import { readFileSync, existsSync } from 'fs';
import * as dotenv from 'dotenv';
import { resolve } from 'path';
import { reviewAskUrl } from '@gitroom/helpers/utils/review.ask.enabled';

// The JWT_SECRET values .env.example and docker-compose.yaml ship with. They
// are public, so an install still using one has no secret at all.
const EXAMPLE_JWT_SECRETS = [
  'random string for your JWT secret, make it long',
  'random string that is unique to every install - just type random characters here!',
];
const MIN_JWT_SECRET_LENGTH = 32;
const ROTATE_JWT_SECRET =
  'Signing in again is needed after a change. Without ENCRYPTION_KEY, set PREVIOUS_ENCRYPTION_KEY to the old value first (see .env.example), or connected channels stop working.';

export class ConfigurationChecker {
  cfg: dotenv.DotenvParseOutput;
  issues: string[] = [];

  readEnvFromFile() {
    const envFile = resolve(__dirname, '../../../.env');

    if (!existsSync(envFile)) {
      console.error('Env file not found!: ', envFile);
      return;
    }

    const handle = readFileSync(envFile, 'utf-8');

    this.cfg = dotenv.parse(handle);
  }

  readEnvFromProcess() {
    this.cfg = process.env;
  }

  check() {
    this.checkDatabaseServers();
    this.checkNonEmpty('JWT_SECRET');
    this.checkIsValidUrl('MAIN_URL');
    this.checkIsValidUrl('FRONTEND_URL');
    this.checkIsValidUrl('NEXT_PUBLIC_BACKEND_URL');
    this.checkIsValidUrl('BACKEND_INTERNAL_URL');
    this.checkNonEmpty('STORAGE_PROVIDER', 'Needed to setup storage.');
    this.checkReviewAskUrl();
    this.checkSecrets();
    this.checkOpenRegistration();
  }

  // An install whose FRONTEND_URL is not on this machine, which others can
  // reach. NODE_ENV cannot tell: the image runs without it.
  isReachable() {
    try {
      const { hostname } = new URL(this.get('FRONTEND_URL') || '');
      return !['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(hostname);
    } catch {
      return false;
    }
  }

  // Warnings only, like every issue here: an install that started with these
  // values must keep starting.
  checkSecrets() {
    const jwtSecret = this.get('JWT_SECRET');
    if (jwtSecret && EXAMPLE_JWT_SECRETS.includes(jwtSecret.trim())) {
      this.issues.push(
        `JWT_SECRET is the example value PostQueen ships with. Set it to a long random string, at least ${MIN_JWT_SECRET_LENGTH} characters. ${ROTATE_JWT_SECRET}`,
      );
    } else if (jwtSecret && jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
      this.issues.push(
        `JWT_SECRET is shorter than ${MIN_JWT_SECRET_LENGTH} characters. Set it to a long random string. ${ROTATE_JWT_SECRET}`,
      );
    }

    if (!this.get('ENCRYPTION_KEY') && this.isReachable()) {
      this.issues.push(
        'ENCRYPTION_KEY not set, so stored channel tokens are encrypted with JWT_SECRET. Set a separate random ENCRYPTION_KEY (see .env.example): tokens stored so far stay readable.',
      );
    }
  }

  // With billing off nothing limits a workspace, and its AI features run on
  // this install's own provider keys.
  checkOpenRegistration() {
    const billing =
      !!this.get('STRIPE_PUBLISHABLE_KEY') && !!this.get('STRIPE_SECRET_KEY');
    if (
      this.get('DISABLE_REGISTRATION') !== 'true' &&
      !billing &&
      this.isReachable()
    ) {
      this.issues.push(
        "Registration is open and billing is off, so anyone who finds this install can sign up and use it, AI features included, on this install's API keys. Set DISABLE_REGISTRATION=true once your own account exists.",
      );
    }
  }

  // Optional, so only a value that cannot be used is reported: the review ask
  // then stays off with no other sign.
  checkReviewAskUrl() {
    const value = this.get('REVIEW_ASK_URL');
    if (value?.trim() && !reviewAskUrl(value)) {
      this.issues.push(
        'REVIEW_ASK_URL is not an https URL, so the review ask stays off.',
      );
    }
  }

  checkNonEmpty(key: string, description?: string): boolean {
    const v = this.get(key);

    if (!description) {
      description = '';
    }

    if (!v) {
      this.issues.push(key + ' not set. ' + description);
      return false;
    }

    if (v.length === 0) {
      this.issues.push(key + ' is empty.' + description);
      return false;
    }

    return true;
  }

  get(key: string): string | undefined {
    return this.cfg[key as keyof typeof this.cfg];
  }

  checkDatabaseServers() {
    this.checkRedis();
    this.checkIsValidUrl('DATABASE_URL');
  }

  checkRedis() {
    if (!this.cfg.REDIS_URL) {
      this.issues.push('REDIS_URL not set');
    }

    try {
      const redisUrl = new URL(this.cfg.REDIS_URL);

      if (redisUrl.protocol !== 'redis:') {
        this.issues.push('REDIS_URL must start with redis://');
      }
    } catch (error) {
      this.issues.push('REDIS_URL is not a valid URL');
    }
  }

  checkIsValidUrl(key: string) {
    if (!this.checkNonEmpty(key)) {
      return;
    }

    const urlString = this.get(key);

    try {
      new URL(urlString);
    } catch (error) {
      this.issues.push(key + ' is not a valid URL');
    }

    if (urlString.endsWith('/')) {
      this.issues.push(key + ' should not end with /');
    }
  }

  hasIssues() {
    return this.issues.length > 0;
  }

  getIssues() {
    return this.issues;
  }

  getIssuesCount() {
    return this.issues.length;
  }
}
