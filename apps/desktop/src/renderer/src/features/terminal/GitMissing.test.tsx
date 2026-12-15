// WIN-247: the line about the missing Git for Windows, and which failed calls get it.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { GIT_MISSING_TEXT } from "@code-gremlin/client/node";
import "@/i18n";
import { GIT_DOWNLOAD_URL } from "../../../../shared/api";
import { GitMissing, saysGitMissing } from "./GitMissing";

afterEach(cleanup);

test("a link to the download", () => {
  render(<GitMissing />);
  expect(screen.getByRole("link").getAttribute("href")).toBe(GIT_DOWNLOAD_URL);
});

test("only the daemon's own message of a command gets it", () => {
  expect(saysGitMissing("bash", GIT_MISSING_TEXT)).toBe(true);
  expect(saysGitMissing("dev_server", GIT_MISSING_TEXT)).toBe(true);
  expect(saysGitMissing("read", GIT_MISSING_TEXT)).toBe(false);
  expect(saysGitMissing("bash", "git: command not found")).toBe(false);
  expect(saysGitMissing("bash", undefined)).toBe(false);
});
