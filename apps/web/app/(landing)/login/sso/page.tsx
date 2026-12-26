"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Suspense, useCallback, useState } from "react";
import { usePostHog } from "posthog-js/react";
import { type SubmitHandler, useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@/components/Button";
import { Button as UIButton } from "@/components/ui/button";
import { Input } from "@/components/Input";
import { toastError, toastSuccess } from "@/components/Toast";
import { useRouter, useSearchParams } from "next/navigation";
import { normalizeInternalPath } from "@/utils/path";
import {
  isRavenDriveChoiceOff,
  writeRavenDriveChoiceCookie,
} from "@/utils/raven-drive-choice";
import type { GetSsoSignInResponse } from "@/app/api/sso/signin/route";
import {
  trackAuthFailure,
  trackAuthStarted,
} from "@/utils/analytics/auth-funnel";

const ORGANIZATION_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const ssoLoginSchema = z.object({
  email: z.string().email("Please enter a valid email address"),
  organizationSlug: z
    .string()
    .trim()
    .max(63, "Organization slug must be 63 characters or fewer")
    .refine(
      (value) => !value || ORGANIZATION_SLUG_PATTERN.test(value),
      "Please enter a valid organization slug",
    )
    .optional(),
});

type SsoLoginBody = z.infer<typeof ssoLoginSchema>;

export default function SSOLoginPage() {
  return (
    <Suspense>
      <SSOLoginForm />
    </Suspense>
  );
}

function SSOLoginForm() {
  const posthog = usePostHog();
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath =
    normalizeInternalPath(searchParams?.get("next")) ?? "/accounts";
  const driveParam = searchParams?.get("drive");
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SsoLoginBody>({
    resolver: zodResolver(ssoLoginSchema),
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showOrganizationSlug, setShowOrganizationSlug] = useState(false);

  const onSubmit: SubmitHandler<SsoLoginBody> = useCallback(
    async (data) => {
      setIsSubmitting(true);
      trackAuthStarted(posthog, "sso");
      // This page has no switch: it carries what the sign-in page showed, and
      // a direct visit starts from "on", so an old cookie can't apply.
      writeRavenDriveChoiceCookie(!isRavenDriveChoiceOff(driveParam));
      try {
        const paramsString = new URLSearchParams({
          email: data.email,
          next: nextPath,
        });
        if (data.organizationSlug)
          paramsString.set("organizationSlug", data.organizationSlug);

        const url = new URL(
          `/api/sso/signin?${paramsString.toString()}`,
          window.location.origin,
        );

        const response = await fetch(url.toString());
        const responseData = await response.json();

        if (!response.ok) {
          trackAuthFailure(posthog, {
            provider: "sso",
            stage: "start",
            errorCode: "sso_start_rejected",
          });
          toastError({
            title: "SSO Sign-in Error",
            description: responseData.error || "Failed to initiate SSO sign-in",
          });
          return;
        }

        const res: GetSsoSignInResponse = responseData;

        if (res.redirectUrl) {
          toastSuccess({ description: "Redirecting to SSO provider..." });
          router.push(res.redirectUrl);
        }
      } catch {
        trackAuthFailure(posthog, {
          provider: "sso",
          stage: "start",
          errorCode: "network_error",
        });
        toastError({
          title: "SSO Sign-in Error",
          description: "An unexpected error occurred. Please try again.",
        });
      } finally {
        setIsSubmitting(false);
      }
    },
    [posthog, router, nextPath, driveParam],
  );

  return (
    <div className="flex h-screen flex-col justify-center text-foreground">
      <div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
        <div className="flex flex-col text-center">
          <h1 className="font-title text-2xl text-foreground">SSO Sign In</h1>
          <p className="mt-4 text-muted-foreground">
            Sign in with your company email address
          </p>
        </div>

        <div className="mt-4">
          <div className="space-y-4">
            <form className="space-y-4" onSubmit={handleSubmit(onSubmit)}>
              <Input
                type="email"
                name="email"
                label="Email"
                registerProps={register("email")}
                error={errors.email}
              />

              {showOrganizationSlug && (
                <Input
                  type="text"
                  name="organizationSlug"
                  label="Organization Slug (optional)"
                  placeholder="your-org-slug"
                  registerProps={register("organizationSlug")}
                  error={errors.organizationSlug}
                />
              )}

              <Button type="submit" size="lg" full loading={isSubmitting}>
                Continue with SSO
              </Button>

              <UIButton
                type="button"
                variant="link"
                size="sm"
                className="w-full"
                onClick={() => setShowOrganizationSlug((show) => !show)}
              >
                {showOrganizationSlug
                  ? "Hide the organization slug"
                  : "Sign in with an organization slug"}
              </UIButton>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
