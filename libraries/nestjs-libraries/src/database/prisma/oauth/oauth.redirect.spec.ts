import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CreateOAuthAppDto } from '../../../dtos/oauth/create-oauth-app.dto.ts';
import { UpdateOAuthAppDto } from '../../../dtos/oauth/update-oauth-app.dto.ts';

// Same loader hook as oauth.hubspot.spec.ts: the service imports the media
// service, whose upload code imports `file-type`.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let OAuthService: any;
before(async () => {
  if (canLoadService) {
    ({ OAuthService } = await import('./oauth.service.ts'));
  }
});

// What the consent screen would run if it navigated there: validator reads
// `javascript:1` as a host and a port when a digit follows the colon
const scripts = [
  'javascript:1/alert(document.domain)//',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
];
const notWeb = [...scripts, 'ftp://files.example/cb', 'client.example/callback'];
const web = [
  'https://client.example/callback',
  'http://localhost:3000/callback',
  'https://app.hubspot.com/oauth/callback',
];

const redirectErrors = async (dto: any, redirectUrl: string) =>
  (
    await validate(
      plainToInstance(dto, { name: 'App', redirectUrl }) as object
    )
  ).filter((error) => error.property === 'redirectUrl');

describe('an OAuth app redirect URL', () => {
  it('is refused unless it is a full http(s) address, on create and update', async () => {
    for (const dto of [CreateOAuthAppDto, UpdateOAuthAppDto]) {
      for (const url of notWeb) {
        assert.equal(
          (await redirectErrors(dto, url)).length,
          1,
          `${dto.name} ${url}`
        );
      }
      for (const url of web) {
        assert.deepEqual(await redirectErrors(dto, url), [], `${dto.name} ${url}`);
      }
    }
  });
});

describe('authorizing a static app', { skip: !canLoadService }, () => {
  const authorize = (app: Record<string, unknown>) =>
    new OAuthService(
      { getAppByClientId: async () => ({ clientId: 'pca_app', ...app }) },
      {},
      {}
    ).validateAuthorizationRequest('pca_app', {});

  it('refuses one saved with a redirect that is not a web address', async () => {
    for (const redirectUrl of notWeb) {
      await assert.rejects(
        authorize({ dynamic: false, redirectUrl }),
        (err: any) =>
          err.getStatus() === 400 && err.message === 'Invalid redirect_uri',
        redirectUrl
      );
    }
  });

  it('keeps every app with a web redirect working', async () => {
    for (const redirectUrl of web) {
      assert.equal(
        (await authorize({ dynamic: false, redirectUrl })).redirectUrl,
        redirectUrl
      );
    }
  });

  it('leaves dynamic clients to their registered redirect URIs, app schemes included', async () => {
    const redirect = 'cursor://anysphere.cursor-mcp/oauth/callback';
    const app = await new OAuthService(
      {
        getAppByClientId: async () => ({
          clientId: 'mcp_app',
          dynamic: true,
          redirectUrl: redirect,
          redirectUris: JSON.stringify([redirect]),
          tokenEndpointAuthMethod: 'none',
        }),
      },
      {},
      {}
    ).validateAuthorizationRequest('mcp_app', {
      redirectUri: redirect,
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
    });
    assert.equal(app.redirectUrl, redirect);
  });
});
