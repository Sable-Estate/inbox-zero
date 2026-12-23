import { z } from "zod";

export const ssoRegistrationBody = z
  .object({
    organizationName: z.string().min(1, "Organization name is required"),
    organizationId: z.string().trim().min(1).optional(),
    providerId: z.string().min(1, "Provider ID is required"),
    domain: z.string().min(1, "Domain is required"),
    protocol: z.enum(["saml", "oidc"]),
    idpMetadata: z.string().optional(),
    oidcIssuer: z.string().optional(),
    oidcClientId: z.string().optional(),
    oidcClientSecret: z.string().optional(),
  })
  // Presence depends on the protocol, and the registration form keeps both
  // protocol field sets registered, so each check is gated on `protocol`.
  .refine(
    (body) => body.protocol !== "saml" || Boolean(body.idpMetadata?.trim()),
    {
      message: "IDP metadata is required",
      path: ["idpMetadata"],
    },
  )
  .refine(
    (body) => body.protocol !== "oidc" || Boolean(body.oidcIssuer?.trim()),
    {
      message: "Issuer URL is required",
      path: ["oidcIssuer"],
    },
  )
  .refine(
    (body) => body.protocol !== "oidc" || Boolean(body.oidcClientId?.trim()),
    {
      message: "Client ID is required",
      path: ["oidcClientId"],
    },
  )
  .refine(
    (body) =>
      body.protocol !== "oidc" || Boolean(body.oidcClientSecret?.trim()),
    {
      message: "Client secret is required",
      path: ["oidcClientSecret"],
    },
  );
export type SsoRegistrationBody = z.infer<typeof ssoRegistrationBody>;
