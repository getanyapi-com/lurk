import { beforeEach, expect, it, vi } from "vitest";
import { describeDb, makeUser } from "./fixtures/db";

/**
 * What creating a project does inside the request. Reading Google for where a
 * product's buyers ask took about five minutes, which is longer than an ingress
 * will hold a request open, so the action reads the page, writes the profile
 * and hands everything else to one queued job.
 */

const runDiscovery = vi.fn();
const generateStructured = vi.fn();
const redirect = vi.fn();
let signedIn: { id: string } = { id: "" };

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("@/lib/auth", () => ({ requireLocalUser: async () => signedIn }));
vi.mock("@/lib/llm", () => ({ generateStructured }));
vi.mock("@/lib/discovery/run", () => ({
  runDiscovery,
  discoveryBudget: () => ({ refreshDays: 7 }),
}));
vi.mock("@/lib/anyapi", () => {
  const clientForUser = async () => ({
    client: {
      web: {
        scrape: async () => ({
          costUsd: 0,
          output: {
            found: true,
            data: {
              url: "https://formcraft.test",
              title: "Formcraft",
              description: "Forms",
              markdown: "Forms that branch. No free plan for students.",
            },
          },
        }),
      },
    },
    funding: "house" as const,
    call: async <T>(fn: () => Promise<T>) => ({ result: await fn(), requestId: null }),
  });
  return {
    clientForUser,
    withClientForUser: async (_userId: string, read: (funded: Awaited<ReturnType<typeof clientForUser>>) => unknown) =>
      read(await clientForUser()),
    tierNameFor: async () => "free" as const,
  };
});

const profile = {
  name: "Formcraft",
  pain: "Forms cannot branch.",
  solution: "A form builder with conditional logic.",
  targetUsers: "Ops teams",
  capabilities: ["branching"],
  exclusions: [],
  notBuyers: [{ text: "students wanting a free plan", sourceText: "No free plan for students" }],
  serviceGeography: "Worldwide",
  destinations: [],
  problemPhrasings: ["forms that branch"],
  platforms: ["Zapier"],
  sellsPlatformData: false,
  competitors: [{ name: "Typeform", domain: "typeform.com" }],
  budgetFit: "Under $50 a month",
};

describeDb("creating a project", () => {
  beforeEach(() => {
    runDiscovery.mockClear();
    redirect.mockClear();
    generateStructured.mockReset();
    generateStructured.mockResolvedValue(profile);
  });

  it("answers the browser without reading Google, and queues the setup instead", async () => {
    const { db } = await import("@/db");
    const schema = await import("@/db/schema");
    const { and, eq, isNull } = await import("drizzle-orm");
    const { createProjectAndProfileAction } = await import(
      "@/app/app/projects/new/actions"
    );
    const user = await makeUser();
    signedIn = { id: user.id };

    const form = new FormData();
    form.set("url", "https://www.formcraft.test");
    await createProjectAndProfileAction({ error: null }, form);

    // Nothing is read inside the request, not even the product's own page.
    expect(runDiscovery).not.toHaveBeenCalled();
    expect(generateStructured).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect.mock.calls[0][0]).toMatch(/^\/app\/leads\?project=/);

    const [made] = await db()
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.userId, user.id));
    expect(made.name).toBe("formcraft.test");
    const queued = await db()
      .select()
      .from(schema.jobs)
      .where(and(eq(schema.jobs.projectId, made.id), isNull(schema.jobs.startedAt)));
    expect(queued.map((row) => row.kind)).toEqual(["discovery_initial"]);

    // The job reads the page before it asks Google anything.
    const { runInitialDiscovery } = await import("@/lib/discovery/initial");
    await runInitialDiscovery(made.id);
    expect(runDiscovery).toHaveBeenCalledTimes(1);
    const [project] = await db()
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, made.id));
    // The page read names the project; the form never asked.
    expect(project.name).toBe("Formcraft");
    expect(project.pain).toBe(profile.pain);
    // A form builder that connects to Zapier does not sell Zapier's data, so
    // nobody is searched for under "zapier scraper".
    expect(project.problemPhrasings).toEqual(["forms that branch"]);
    // The competitor the page reading named is there before discovery has run.
    const competitors = await db()
      .select()
      .from(schema.projectCompetitors)
      .where(eq(schema.projectCompetitors.projectId, made.id));
    expect(competitors.map((row) => [row.name, row.domain, row.source])).toEqual([
      ["Typeform", "typeform.com", "page"],
    ]);
  });
});
