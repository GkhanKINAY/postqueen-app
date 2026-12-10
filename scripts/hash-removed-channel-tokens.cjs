#!/usr/bin/env node
/**
 * Replaces the credentials removed channels still hold with their hash.
 *
 * Removing a channel (IntegrationRepository.deleteChannel) replaces its token,
 * refresh token and custom instance details with their md5, so a removed
 * channel holds nothing that signs in to the platform. A channel removed
 * before deleteChannel did that still holds them. This runs each such channel
 * through deleteChannel itself, so it ends up exactly as a removal leaves a
 * channel today; its removal date and everything else stay as they are.
 *
 * A value counts as hashed when it is what deleteChannel writes: 32 lowercase
 * hex digits. A channel with any value that is not is passed through again,
 * and deleteChannel hashes all three of its values together, as it always has.
 *
 * Prints counts only: never an id, a name or a value. Changes nothing unless
 * given --apply.
 *
 * It runs from the built backend, in its directory, with the environment the
 * backend runs with. In the production container:
 *
 *   docker exec postqueen sh -c "cd /app/apps/backend && node --experimental-require-module /app/scripts/hash-removed-channel-tokens.cjs"
 *   docker exec postqueen sh -c "cd /app/apps/backend && node --experimental-require-module /app/scripts/hash-removed-channel-tokens.cjs --apply"
 *
 * On an image built before this file existed, pipe it in instead:
 *
 *   docker exec -i postqueen sh -c "cd /app/apps/backend && node --experimental-require-module - --apply" < scripts/hash-removed-channel-tokens.cjs
 *
 * Locally: `pnpm run build:backend`, then the same from apps/backend with the
 * repo's .env loaded.
 */
const path = require('node:path');

const APPLY = process.argv.includes('--apply');

const fromDist = (file) =>
  path.join(process.cwd(), 'dist/libraries/nestjs-libraries/src', file);
const { PrismaService } = require(
  fromDist('database/prisma/prisma.service.js')
);
const { IntegrationRepository } = require(
  fromDist('database/prisma/integrations/integration.repository.js')
);

// What deleteChannel writes for a value: its md5, in hex.
const HASHED = /^[0-9a-f]{32}$/;
const FIELDS = ['token', 'refreshToken', 'customInstanceDetails'];
const holds = (value) => typeof value === 'string' && !HASHED.test(value);

async function main() {
  const prisma = new PrismaService();
  // deleteChannel reads and writes the integration model only.
  const repository = new IntegrationRepository({ model: prisma });

  // Read through PrismaService, as deleteChannel reads it: the stored token
  // and refresh token come back decrypted, which is what it hashes.
  const removed = await prisma.integration.findMany({
    where: { deletedAt: { not: null } },
    select: {
      id: true,
      organizationId: true,
      token: true,
      refreshToken: true,
      customInstanceDetails: true,
    },
  });

  const holding = removed.filter((row) =>
    FIELDS.some((field) => holds(row[field]))
  );
  const byField = Object.fromEntries(
    FIELDS.map((field) => [
      field,
      holding.filter((row) => holds(row[field])).length,
    ])
  );

  console.log(`Mode: ${APPLY ? 'apply' : 'dry run (pass --apply to write)'}`);
  console.log(`Removed channels: ${removed.length}`);
  console.log(`Already hashed: ${removed.length - holding.length}`);
  console.log(`Still holding a credential: ${holding.length}`);
  for (const field of FIELDS) {
    console.log(`  with ${field}: ${byField[field]}`);
  }

  if (!APPLY) {
    return;
  }

  let hashed = 0;
  let failed = 0;
  for (const row of holding) {
    try {
      await repository.deleteChannel(row.organizationId, row.id);
      hashed++;
    } catch {
      failed++;
    }
  }
  console.log(`Hashed: ${hashed}`);
  console.log(`Failed: ${failed}`);
  if (failed) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    // The message only: a stack can carry a connection string.
    console.error(`Stopped: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  })
  // An import can hold a connection open (Redis), which keeps the process up.
  .finally(() => process.exit());
