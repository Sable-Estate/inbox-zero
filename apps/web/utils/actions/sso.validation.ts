import { z } from "zod";

// Stored lowercased, so the sign-in lookup can be a plain equality match that
// an index can serve. An email domain always has a dot, hence two labels.
const DOMAIN_PATTERN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const httpsIssuer = z
  .string()
  .trim()
  .url("Enter a valid issuer URL")
  .refine((issuer) => issuer.startsWith("https://"), {
    message: "Issuer URL must use https",
  });

export const ssoRegistrationBody = z
  .object({
    organizationName: z.string().min(1, "Organization name is required"),
    organizationId: z.string().trim().min(1).optional(),
    providerId: z.string().min(1, "Provider ID is required"),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .min(1, "Domain is required")
      .regex(DOMAIN_PATTERN, "Enter a valid domain, e.g. your-company.com"),
    protocol: z.enum(["saml", "oidc"]),
    idpMetadata: z.string().optional(),
    oidcIssuer: z.string().trim().optional(),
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
  // Kept separate from the presence check above so a blank issuer still reads
  // as missing instead of as a malformed URL.
  .refine(
    (body) =>
      body.protocol !== "oidc" ||
      !body.oidcIssuer?.trim() ||
      httpsIssuer.safeParse(body.oidcIssuer).success,
    {
      message: "Issuer URL must be a valid https URL",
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
