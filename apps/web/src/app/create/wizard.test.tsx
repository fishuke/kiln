// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftKey, saveDraft, type FactoryDraft } from "@/lib/factory-draft";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, onClick, children, ...rest }: { href: string; onClick?: (e: unknown) => void; children?: React.ReactNode }) => (
    <a
      href={href}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        e.preventDefault();
      }}
    >
      {children}
    </a>
  ),
}));
const createFactoryFromWizard = vi.fn();
vi.mock("./actions", () => ({ createFactoryFromWizard: (...a: unknown[]) => createFactoryFromWizard(...a), testConnections: async () => [] }));
vi.mock("@/app/actions", () => ({ connectRepo: vi.fn() }));
vi.mock("@/app/f/[factory]/settings/actions", () => ({ loadConnectionOptions: async () => [], uploadFile: vi.fn() }));
vi.mock("@/components/kiln/resource-pickers", () => ({ ModelSelect: () => null }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { CreateWizard } = await import("./wizard");

const KEY = draftKey("team-1", "user-1")!;
const saved = (): FactoryDraft | null => {
  const raw = localStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as { draft: FactoryDraft }).draft : null;
};
const wizard = () => render(<CreateWizard connections={[]} takenAliases={[]} templates={[]} team="team-1" user="user-1" />);
const base: FactoryDraft = {
  step: 1,
  forge: "github",
  repos: [{ owner: "acme", name: "web" }],
  name: "Storefront",
  alias: "",
  aliasTouched: false,
  description: "Sells things",
  avatarKey: "",
  flow: "simple",
  agents: ["implement"],
  chat: [],
  tracker: null,
  selfImprovement: true,
  preset: "quality",
  models: {},
  automations: null,
  enableLearning: true,
  firstTask: "",
};

beforeEach(() => {
  localStorage.clear();
  push.mockReset();
  createFactoryFromWizard.mockReset();
});
afterEach(cleanup);

describe("create factory wizard draft", () => {
  it("keeps nothing when the person is unknown", async () => {
    render(<CreateWizard connections={[]} takenAliases={[]} templates={[]} team="team-1" />);
    fireEvent.click((await screen.findAllByText("Connect"))[0]!);
    await act(async () => {});
    expect(localStorage.length).toBe(0);
  });

  it("saves the chosen code host when Connect leaves the page", async () => {
    wizard();
    await waitFor(() => expect(saved()).not.toBeNull());
    fireEvent.click(screen.getAllByText("Connect")[0]!);
    expect(saved()).toMatchObject({ forge: "github", step: 0 });
  });

  it("comes back to the step and answers that were filled in", async () => {
    saveDraft(localStorage, KEY, base, Date.now());
    wizard();
    expect(await screen.findByRole("heading", { name: "Set up your factory" })).toBeTruthy();
    expect((screen.getByLabelText("Factory name", { exact: false }) as HTMLInputElement).value).toBe("Storefront");
    expect(screen.getByText("acme/web")).toBeTruthy();
  });

  it("saves what is typed", async () => {
    saveDraft(localStorage, KEY, base, Date.now());
    wizard();
    const input = (await screen.findByDisplayValue("Storefront")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Shop" } });
    await waitFor(() => expect(saved()?.name).toBe("Shop"));
  });

  it("clears the draft on Exit", async () => {
    saveDraft(localStorage, KEY, base, Date.now());
    wizard();
    await screen.findByDisplayValue("Storefront");
    fireEvent.click(screen.getByText("Exit"));
    expect(saved()).toBeNull();
  });

  it("clears the draft once the factory is created", async () => {
    createFactoryFromWizard.mockResolvedValue({ ok: true, factory: "storefront" });
    saveDraft(localStorage, KEY, { ...base, step: 7 }, Date.now());
    wizard();
    fireEvent.click(await screen.findByText("Test connections"));
    const create = (await screen.findByText("Create factory")).closest("button")!;
    await waitFor(() => expect(create.disabled).toBe(false));
    await act(async () => fireEvent.click(create));
    await waitFor(() => expect(createFactoryFromWizard).toHaveBeenCalled());
    await waitFor(() => expect(push).toHaveBeenCalledWith("/f/storefront/dashboard"));
    expect(saved()).toBeNull();
  });

  it("does not let a chat integration that is not connected be turned on", async () => {
    saveDraft(localStorage, KEY, { ...base, step: 3, chat: [{ type: "slack", channels: [] }] }, Date.now());
    render(<CreateWizard connections={[{ id: "discord", provider: "discord", status: "connected" }]} takenAliases={[]} templates={[]} team="team-1" user="user-1" />);
    const slack = (await screen.findByLabelText("Use Slack")) as HTMLButtonElement;
    // The draft picked Slack before leaving to connect it, but it did not get connected.
    expect(slack.getAttribute("aria-checked")).toBe("false");
    expect(slack.hasAttribute("disabled") || slack.getAttribute("aria-disabled") === "true" || slack.hasAttribute("data-disabled")).toBe(true);
    const discord = screen.getByLabelText("Use Discord");
    expect(discord.hasAttribute("disabled") || discord.getAttribute("aria-disabled") === "true" || discord.hasAttribute("data-disabled")).toBe(false);
    await waitFor(() => expect(saved()?.chat).toEqual([]));
  });

  it("picks Jira only once it is connected, also when the server configures it", async () => {
    saveDraft(localStorage, KEY, { ...base, step: 4 }, Date.now());
    const { unmount } = wizard();
    fireEvent.click(await screen.findByText("Jira"));
    expect(screen.queryByLabelText("Pick Jira projects")).toBeNull();
    unmount();
    render(<CreateWizard connections={[{ id: "jira", provider: "jira", status: "connected", env: true }]} takenAliases={[]} templates={[]} team="team-1" user="user-1" />);
    fireEvent.click(await screen.findByText("Jira"));
    expect(await screen.findByLabelText("Pick Jira projects")).toBeTruthy();
  });
});
