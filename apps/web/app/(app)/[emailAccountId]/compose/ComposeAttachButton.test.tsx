// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposeAttachButton } from "./ComposeAttachButton";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness({
  ravenDriveReady,
  onAttachFromDevice,
  onAttachFromRavenDrive,
  initialMenuOpen = false,
}: {
  ravenDriveReady: boolean;
  onAttachFromDevice: () => void;
  onAttachFromRavenDrive: () => void;
  initialMenuOpen?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(initialMenuOpen);
  return (
    <ComposeAttachButton
      disabled={false}
      menuOpen={menuOpen}
      onAttachFromDevice={onAttachFromDevice}
      onAttachFromRavenDrive={onAttachFromRavenDrive}
      onMenuOpenChange={setMenuOpen}
      ravenDriveReady={ravenDriveReady}
      shortcutOwnerId="form-1"
    />
  );
}

describe("ComposeAttachButton", () => {
  it("opens the device file picker immediately when Raven Drive is not ready", () => {
    const onDevice = vi.fn();
    const onDrive = vi.fn();
    render(
      <Harness
        onAttachFromDevice={onDevice}
        onAttachFromRavenDrive={onDrive}
        ravenDriveReady={false}
      />,
    );

    const button = screen.getByRole("button", { name: "Attach files" });
    fireEvent.click(button);

    expect(onDevice).toHaveBeenCalledTimes(1);
    expect(onDrive).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("menuitem", { name: "From Raven Drive" }),
    ).toBeNull();
  });

  it("offers From this device and From Raven Drive when Raven Drive is ready", async () => {
    const onDevice = vi.fn();
    const onDrive = vi.fn();
    render(
      <Harness
        onAttachFromDevice={onDevice}
        onAttachFromRavenDrive={onDrive}
        ravenDriveReady
      />,
    );

    const button = screen.getByRole("button", { name: "Attach files" });
    fireEvent.keyDown(button, { key: "Enter" });

    const deviceItem = await screen.findByRole("menuitem", {
      name: "From this device",
    });
    const driveItem = await screen.findByRole("menuitem", {
      name: "From Raven Drive",
    });
    expect(onDevice).not.toHaveBeenCalled();

    fireEvent.click(driveItem);
    await waitFor(() => expect(onDrive).toHaveBeenCalledTimes(1));
    expect(onDevice).not.toHaveBeenCalled();

    fireEvent.keyDown(button, { key: "Enter" });
    const deviceItemAgain = await screen.findByRole("menuitem", {
      name: "From this device",
    });
    expect(deviceItem).toBeTruthy();
    fireEvent.click(deviceItemAgain);
    await waitFor(() => expect(onDevice).toHaveBeenCalledTimes(1));
  });
});
