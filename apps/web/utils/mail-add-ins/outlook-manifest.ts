// Fixed so that a changed manifest is the same add-in for the administrator.
export const OUTLOOK_ADDIN_ID = "6d1f2a58-3b94-4c7e-9a05-b8e41c7d2f63";
export const OUTLOOK_ADDIN_VERSION = "1.0.0.0";
export const OUTLOOK_ADDIN_SCOPE_NAME = "access_as_user";

/** Add-in only manifest: the newer JSON format does not work in Outlook for Mac. */
export function buildOutlookManifest({
  origin,
  clientId,
}: {
  origin: string;
  clientId: string;
}) {
  const o = escapeXml(origin);
  const id = escapeXml(clientId);
  const host = escapeXml(new URL(origin).host);
  return `<?xml version="1.0" encoding="UTF-8"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:bt="http://schemas.microsoft.com/office/officeappbasictypes/1.0" xmlns:mailappor="http://schemas.microsoft.com/office/mailappversionoverrides/1.0" xsi:type="MailApp">
  <Id>${OUTLOOK_ADDIN_ID}</Id>
  <Version>${OUTLOOK_ADDIN_VERSION}</Version>
  <ProviderName>Raven Elite</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="Read status"/>
  <Description DefaultValue="Shows when mail written in Outlook has been read."/>
  <IconUrl DefaultValue="${o}/icons/icon-192x192.png"/>
  <HighResolutionIconUrl DefaultValue="${o}/icons/icon-512x512.png"/>
  <SupportUrl DefaultValue="${o}"/>
  <AppDomains>
    <AppDomain>${o}</AppDomain>
  </AppDomains>
  <Hosts>
    <Host Name="Mailbox"/>
  </Hosts>
  <Requirements>
    <Sets>
      <Set Name="Mailbox" MinVersion="1.10"/>
    </Sets>
  </Requirements>
  <FormSettings>
    <Form xsi:type="ItemRead">
      <DesktopSettings>
        <SourceLocation DefaultValue="${o}/outlook-addin/pane"/>
        <RequestedHeight>250</RequestedHeight>
      </DesktopSettings>
    </Form>
  </FormSettings>
  <Permissions>ReadWriteItem</Permissions>
  <Rule xsi:type="RuleCollection" Mode="Or">
    <Rule xsi:type="ItemIs" ItemType="Message" FormType="Edit"/>
  </Rule>
  <DisableEntityHighlighting>false</DisableEntityHighlighting>
  <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides" xsi:type="VersionOverridesV1_0">
    <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides/1.1" xsi:type="VersionOverridesV1_1">
      <Requirements>
        <bt:Sets DefaultMinVersion="1.10">
          <bt:Set Name="Mailbox"/>
        </bt:Sets>
      </Requirements>
      <Hosts>
        <Host xsi:type="MailHost">
          <Runtimes>
            <Runtime resid="PaneUrl">
              <Override type="javascript" resid="ScriptUrl"/>
            </Runtime>
          </Runtimes>
          <DesktopFormFactor>
            <ExtendedPermissions>
              <ExtendedPermission>AppendOnSend</ExtendedPermission>
            </ExtendedPermissions>
            <FunctionFile resid="PaneUrl"/>
            <ExtensionPoint xsi:type="LaunchEvent">
              <LaunchEvents>
                <LaunchEvent Type="OnMessageCompose" FunctionName="onMessageComposeHandler"/>
              </LaunchEvents>
              <SourceLocation resid="PaneUrl"/>
            </ExtensionPoint>
          </DesktopFormFactor>
        </Host>
      </Hosts>
      <Resources>
        <bt:Urls>
          <bt:Url id="PaneUrl" DefaultValue="${o}/outlook-addin/pane"/>
          <bt:Url id="ScriptUrl" DefaultValue="${o}/outlook-addin/commands.js"/>
        </bt:Urls>
      </Resources>
      <WebApplicationInfo>
        <Id>${id}</Id>
        <Resource>api://${host}/${id}</Resource>
        <Scopes>
          <Scope>profile</Scope>
          <Scope>openid</Scope>
        </Scopes>
      </WebApplicationInfo>
    </VersionOverrides>
  </VersionOverrides>
</OfficeApp>
`;
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
