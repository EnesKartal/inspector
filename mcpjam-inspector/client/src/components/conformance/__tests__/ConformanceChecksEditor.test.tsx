import type { ComponentProps } from "react";
import { useState } from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createConnectedServer, createHttpServerConfig } from "@/test/factories";
import type { ConformanceProbes } from "@/hooks/use-conformance-probes";
import type {
  ConformanceSelection,
  ProtocolVersionPin,
} from "@/hooks/use-conformance-run";
import { ConformanceChecksEditor } from "../ConformanceChecksEditor";
import type { ConformanceCheckPicker } from "../ConformanceCheckPicker";

type PickerProps = ComponentProps<typeof ConformanceCheckPicker>;
const IMAGE_CHECK = "prompt-image-data-base64";
const MIME_CHECK = "prompt-embedded-resource-mime-type";
const PROMPT_CHECKS = [IMAGE_CHECK, MIME_CHECK] as const;

vi.mock("../ConformanceCheckPicker", () => ({
  ConformanceCheckPicker: (props: PickerProps) =>
    PROMPT_CHECKS.map((id) => {
      const selected = props.selection.protocol ?? PROMPT_CHECKS;
      const isPicked = selected.includes(id);
      return (
        <section key={id} aria-label={id}>
          <button
            onClick={() =>
              props.onChange({
                ...props.selection,
                protocol: isPicked
                  ? selected.filter((check) => check !== id)
                  : [...selected, id],
              })
            }
          >
            Toggle prompt check
          </button>
          {props.renderCheckExtra?.(
            "protocol",
            id,
            () => isPicked,
            () => id,
            true,
          )}
        </section>
      );
    }),
}));

vi.mock("../ConformanceProbeField", () => ({
  useProbeTools: () => ({ status: "ready", tools: [], truncated: false }),
  ProbeCheckExtra: () => null,
}));

vi.mock("@/lib/apis/mcp-prompts-api", () => ({
  listPromptsForConformancePicker: vi
    .fn()
    .mockResolvedValue([{ name: "hello-prompt" }]),
}));

function Editor() {
  const [server, setServer] = useState(() =>
    createConnectedServer({
      name: "server",
      config: createHttpServerConfig("http://localhost:8787/mcp"),
    }),
  );
  const [selection, setSelection] = useState<ConformanceSelection>({});
  const [probes, setProbes] = useState<ConformanceProbes>({
    promptOverrides: {
      [IMAGE_CHECK]: { promptName: "hello-prompt" },
      [MIME_CHECK]: { promptName: "embedded-resource-prompt" },
    },
  });
  const [valid, setValid] = useState(true);

  return (
    <>
      <ConformanceChecksEditor
        server={server}
        versionPin={"2025-11-25" as ProtocolVersionPin}
        selection={selection}
        onChange={setSelection}
        probes={probes}
        onProbesChange={setProbes}
        onValidChange={setValid}
      />
      <button disabled={!valid}>Run</button>
      <button
        onClick={() =>
          setServer((current) => ({
            ...current,
            connectionStatus:
              current.connectionStatus === "connected"
                ? "disconnected"
                : "connected",
          }))
        }
      >
        Toggle connection
      </button>
    </>
  );
}

it("clears invalid prompt drafts when reconnecting remounts the row", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  const image = within(screen.getByRole("region", { name: IMAGE_CHECK }));
  const argumentsField = image.getByRole("textbox", { name: "Arguments (JSON)" });
  fireEvent.change(argumentsField, { target: { value: "not-json" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Run" })).toBeDisabled());

  await user.click(screen.getByRole("button", { name: "Toggle connection" }));
  await user.click(screen.getByRole("button", { name: "Toggle connection" }));

  await waitFor(() => expect(screen.getByRole("button", { name: "Run" })).toBeEnabled());
});

it("keeps prompt overrides and draft validity independent between rows", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  const image = within(screen.getByRole("region", { name: IMAGE_CHECK }));
  const mime = within(screen.getByRole("region", { name: MIME_CHECK }));
  const args = { name: "Arguments (JSON)" };
  expect(image.getByRole("combobox")).toHaveTextContent("hello-prompt");
  expect(mime.getByRole("combobox")).toHaveTextContent(
    "embedded-resource-prompt",
  );
  fireEvent.change(mime.getByRole("textbox", args), {
    target: { value: '{"name":"Ada"}' },
  });
  expect(image.getByRole("textbox", args)).toHaveValue("");

  fireEvent.change(mime.getByRole("textbox", args), {
    target: { value: "not-json" },
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled(),
  );
  fireEvent.change(image.getByRole("textbox", args), {
    target: { value: '{"name":"Grace"}' },
  });
  expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  await user.click(mime.getByRole("button", { name: "Toggle prompt check" }));

  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled(),
  );
});
