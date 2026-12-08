import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OrganizationRepository } from './organization.repository.ts';
import { OrganizationService } from './organization.service.ts';

type Member = {
  organizationId: string;
  role: 'USER' | 'ADMIN' | 'SUPERADMIN';
  disabled: boolean;
  user: { isSuperAdmin: boolean; deletedAt: Date | null };
};

// The two membership lookups canUseSuperAdminApi makes, answered from a list
// of memberships with the filters Prisma would apply
const matches = (member: Member, where: any) =>
  member.organizationId === where.organizationId &&
  member.disabled === where.disabled &&
  (where.role === undefined ||
    (typeof where.role === 'string'
      ? member.role === where.role
      : where.role.in.includes(member.role))) &&
  member.user.isSuperAdmin === where.user.isSuperAdmin &&
  member.user.deletedAt === where.user.deletedAt;

const canUse = (members: Member[]) =>
  new OrganizationService(
    new OrganizationRepository(
      {} as any,
      {
        model: {
          userOrganization: {
            findFirst: async ({ where }: any) =>
              members.find((member) => matches(member, where)) || null,
          },
        },
      } as any,
      {} as any,
      {} as any
    ),
    {} as any
  ).canUseSuperAdminApi('org-1');

const member = (
  role: Member['role'],
  isSuperAdmin: boolean,
  extra: Partial<Member> = {}
): Member => ({
  organizationId: 'org-1',
  role,
  disabled: false,
  user: { isSuperAdmin, deletedAt: null },
  ...extra,
});

describe('the super-admin API', () => {
  it("answers for a platform superuser's own workspace", async () => {
    assert.equal(await canUse([member('SUPERADMIN', true)]), true);
  });

  it('does not answer for a workspace a superuser was only invited into', async () => {
    // its owner left the account behind: no other privileged member is live
    const ownerGone = member('SUPERADMIN', false, {
      user: { isSuperAdmin: false, deletedAt: new Date() },
    });
    for (const role of ['USER', 'ADMIN'] as const) {
      assert.equal(await canUse([ownerGone, member(role, true)]), false, role);
    }
  });

  it('does not answer where a customer is an admin next to the superuser', async () => {
    assert.equal(
      await canUse([member('SUPERADMIN', true), member('ADMIN', false)]),
      false
    );
  });
});
