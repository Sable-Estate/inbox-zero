import { z } from "zod";

const teamName = z
  .string()
  .trim()
  .min(1, "Team name is required")
  .max(100, "Team name must be less than 100 characters");
const description = z.string().trim().max(500).optional();
const ids = { organizationId: z.string().min(1), teamId: z.string().min(1) };

export const createTeamBody = z.object({
  organizationId: z.string().min(1),
  name: teamName,
  description,
});
export type CreateTeamBody = z.infer<typeof createTeamBody>;

export const renameTeamBody = z.object({
  ...ids,
  name: teamName,
  description,
});
export type RenameTeamBody = z.infer<typeof renameTeamBody>;

export const teamIdBody = z.object(ids);
export type TeamIdBody = z.infer<typeof teamIdBody>;

export const addTeamMemberBody = z.object({
  ...ids,
  memberId: z.string().min(1),
});
export type AddTeamMemberBody = z.infer<typeof addTeamMemberBody>;

export const removeTeamMemberBody = addTeamMemberBody;

export const updateTeamMemberRoleBody = z.object({
  ...ids,
  memberId: z.string().min(1),
  role: z.enum(["LEAD", "MEMBER"]),
});
export type UpdateTeamMemberRoleBody = z.infer<typeof updateTeamMemberRoleBody>;
