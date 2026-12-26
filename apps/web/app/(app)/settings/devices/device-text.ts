import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { DeviceDescription } from "@/utils/devices/describe-device";

export function getDeviceLabel(i18n: I18n, device: DeviceDescription) {
  switch (device.kind) {
    case "browser": {
      const { browser, os } = device;
      return i18n._(msg`${browser} on ${os}`);
    }
    case "iphone-app":
      return i18n._(msg`iPhone app`);
    case "mac-app":
      return i18n._(msg`Mac app`);
    case "unknown":
      return i18n._(msg`Another device`);
  }
}

// "Signed in 12 December"; the year only when it is not this one.
export function getSignedInText(
  i18n: I18n,
  signedInAt: string,
  now = new Date(),
) {
  const date = new Date(signedInAt);
  const text = new Intl.DateTimeFormat(i18n.locale, {
    day: "numeric",
    month: "long",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
  return i18n._(msg`Signed in ${text}`);
}

export function getCurrentDeviceDetail(i18n: I18n, device: DeviceDescription) {
  const label = getDeviceLabel(i18n, device);
  return i18n._(msg`${label}, in use now`);
}

export function getDisconnectFailedText(i18n: I18n, name: string) {
  return i18n._(msg`Couldn't disconnect ${name}. Try again.`);
}

export function getAccessKeyText(i18n: I18n, name: string | null) {
  return name ? i18n._(msg`Access key: ${name}`) : i18n._(msg`Access key`);
}

export function getEventText(i18n: I18n, event: string) {
  switch (event) {
    case "SIGNED_IN":
      return i18n._(msg`Signed in`);
    case "SIGNED_OUT":
      return i18n._(msg`Signed out`);
    case "SIGNED_OUT_ELSEWHERE":
      return i18n._(msg`Signed out from another device`);
    case "APP_CONNECTED":
      return i18n._(msg`AI app connected`);
    case "APP_DISCONNECTED":
      return i18n._(msg`AI app disconnected`);
    default:
      return event;
  }
}

export function getMethodText(i18n: I18n, method: string | null) {
  switch (method) {
    case "GOOGLE":
      return "Google";
    case "MICROSOFT":
      return "Microsoft";
    case "APPLE":
      return "Apple";
    case "COMPANY":
      return i18n._(msg`Company sign-in`);
    case "EMAIL_CODE":
      return i18n._(msg`Email code`);
    case "PHONE_APP":
      return i18n._(msg`Phone app`);
    case "MAC_APP":
      return i18n._(msg`Mac app`);
    case "CONNECTOR":
      return i18n._(msg`AI app`);
    default:
      return null;
  }
}
