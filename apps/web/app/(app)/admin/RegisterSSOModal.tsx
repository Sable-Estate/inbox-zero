"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useAction } from "next-safe-action/hooks";
import { useCallback } from "react";
import { type SubmitHandler, useForm } from "react-hook-form";
import { ErrorMessage, Input, Label } from "@/components/Input";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { AutosizeTextarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { registerSSOProviderAction } from "@/utils/actions/sso";
import {
  type SsoRegistrationBody,
  ssoRegistrationBody,
} from "@/utils/actions/sso.validation";
import { useDialogState } from "@/hooks/useDialogState";

export function RegisterSSOModal() {
  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
    reset,
  } = useForm<SsoRegistrationBody>({
    resolver: zodResolver(ssoRegistrationBody),
    defaultValues: { protocol: "saml" },
  });

  const protocol = watch("protocol");

  const { isOpen, onToggle, onClose } = useDialogState();

  const { executeAsync: executeRegisterSSO, isExecuting } = useAction(
    registerSSOProviderAction,
  );

  const onSubmit: SubmitHandler<SsoRegistrationBody> = useCallback(
    async (data) => {
      const result = await executeRegisterSSO(data);

      if (result?.serverError) {
        toastError({
          title: "Error registering SSO",
          description: result.serverError,
        });
      } else {
        toastSuccess({
          title: "SSO registered successfully",
          description: `${protocol === "saml" ? "ACS URL" : "Redirect URI"}: ${result?.data?.callbackUrl}`,
        });
        reset();
        onClose();
      }
    },
    [executeRegisterSSO, protocol, reset, onClose],
  );

  return (
    <Dialog open={isOpen} onOpenChange={onToggle}>
      <DialogTrigger asChild>
        <Button>Register SSO Provider</Button>
      </DialogTrigger>

      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Enterprise SSO Registration</DialogTitle>
          <DialogDescription>
            Configure Single Sign-On for your organization with a SAML or an
            OIDC identity provider. This will enable your team to sign in using
            your own identity provider.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
          <div className="grid grid-cols-1 gap-4">
            <div className="space-y-2">
              <Label name="protocol" label="Protocol" />
              <Select
                value={protocol}
                onValueChange={(value) =>
                  setValue("protocol", value as SsoRegistrationBody["protocol"])
                }
              >
                <SelectTrigger className="mt-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="saml">SAML</SelectItem>
                  <SelectItem value="oidc">OIDC</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Input
              type="text"
              name="organizationName"
              label="Organization Name"
              placeholder="e.g., Your Company"
              registerProps={register("organizationName")}
              error={errors.organizationName}
            />

            <Input
              type="text"
              name="organizationId"
              label="Existing Organization ID (optional)"
              placeholder="Required when attaching SSO to an existing organization"
              registerProps={register("organizationId", {
                setValueAs: (value) => value || undefined,
              })}
              error={errors.organizationId}
            />

            <Input
              type="text"
              name="providerId"
              label="Provider ID"
              placeholder="e.g., your-company-saml"
              registerProps={register("providerId")}
              error={errors.providerId}
            />

            <Input
              type="text"
              name="domain"
              label="Domain"
              placeholder="e.g., your-company.com"
              registerProps={register("domain")}
              error={errors.domain}
            />

            {protocol === "saml" ? (
              <div className="space-y-2">
                <Label name="idpMetadata" label="IDP Metadata (XML)" />
                <AutosizeTextarea
                  id="idpMetadata"
                  minRows={3}
                  rows={3}
                  {...register("idpMetadata")}
                  placeholder="Paste your SAML IDP metadata XML from your identity provider here."
                />
                {errors.idpMetadata && (
                  <ErrorMessage message={errors.idpMetadata.message ?? ""} />
                )}
              </div>
            ) : (
              <>
                <Input
                  type="text"
                  name="oidcIssuer"
                  label="Issuer URL"
                  placeholder="e.g., https://idp.your-company.com/oidc"
                  registerProps={register("oidcIssuer")}
                  error={errors.oidcIssuer}
                />

                <Input
                  type="text"
                  name="oidcClientId"
                  label="Client ID"
                  registerProps={register("oidcClientId")}
                  error={errors.oidcClientId}
                />

                <Input
                  type="password"
                  name="oidcClientSecret"
                  label="Client Secret"
                  registerProps={register("oidcClientSecret")}
                  error={errors.oidcClientSecret}
                />
              </>
            )}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button type="submit" loading={isExecuting}>
              Register SSO
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
