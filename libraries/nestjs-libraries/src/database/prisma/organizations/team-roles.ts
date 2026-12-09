export type OrgRole = 'USER' | 'ADMIN' | 'SUPERADMIN';

export const roleLevel = (role: OrgRole | string) =>
  role === 'USER' ? 0 : role === 'ADMIN' ? 1 : 2;

/**
 * Remove a member: an admin or the Super Admin, at least the target's level,
 * so an admin can remove another admin, as upstream lets them. Removing
 * yourself (Leave) and the last Super Admin are refused by the service.
 */
export const canRemoveMember = (
  myRole: OrgRole | string,
  targetRole: OrgRole | string
) => roleLevel(myRole) > 0 && roleLevel(myRole) >= roleLevel(targetRole);

/**
 * Change a role: only the Super Admin, to User or Admin, of anyone who is not
 * a Super Admin (that role moves only by an ownership transfer), as upstream.
 */
export const canChangeRole = (args: {
  myRole: OrgRole | string;
  targetRole: OrgRole | string;
  nextRole: string;
}) => {
  if (args.nextRole !== 'USER' && args.nextRole !== 'ADMIN') {
    return false;
  }
  if (args.targetRole === 'SUPERADMIN') {
    return false;
  }
  return args.myRole === 'SUPERADMIN';
};

export const isLastSuperAdmin = (
  superAdminCount: number,
  targetRole: OrgRole | string
) => targetRole === 'SUPERADMIN' && superAdminCount <= 1;

export const canLeaveWorkspace = (args: {
  myRole: OrgRole | string;
  superAdminCount: number;
}) => !isLastSuperAdmin(args.superAdminCount, args.myRole);

export const canTransferOwnership = (args: {
  myRole: OrgRole | string;
  targetRole: OrgRole | string;
  confirm: boolean;
}) =>
  !!args.confirm &&
  args.myRole === 'SUPERADMIN' &&
  args.targetRole === 'ADMIN';
