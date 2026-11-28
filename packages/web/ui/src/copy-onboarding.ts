import type { Runtime, UpstreamProblem, UpstreamProblemCode } from "./api/onboarding";

/**
 * Words for adding servers: what each failure means and what fixes it, and
 * how to install each runtime on each OS. Owned by workstream G1; G2 reads it.
 *
 * No React in here on purpose: test/copy-onboarding.test.ts imports this file
 * straight into node to check that every problem code and every runtime has
 * words, so a new code added to the contract fails a test instead of showing
 * an empty box to somebody whose server just broke.
 *
 * Text may use `backticks` for something to type and **stars** for bold; the
 * start page and the setup screen render both.
 */

export type FixAction =
  | "install-runtime" // open install steps for detail.runtime
  | "start-runtime" // e.g. open Docker Desktop
  | "choose-folder"
  | "replace-key"
  | "sign-in"
  | "check-address"
  | "allow-address"
  | "retry"
  | "show-details";

export interface ProblemWords {
  title: string;
  explain: string;
  fix?: { label: string; action: FixAction };
}

/*
 * Each `explain` says what happened, then why it usually happens, in that
 * order, so the first sentence alone is still useful in a narrow card.
 */
export const PROBLEM: Record<UpstreamProblemCode, ProblemWords> = {
  "command-not-found": {
    title: "The program could not be found",
    explain:
      "The program this server starts with isn't on this computer, or isn't where it used to be. This usually means something it needs was never installed, or was moved by an update.",
    // Not "Back to settings": the screen already has that button, and two of one name confused (UT6 N2).
    fix: { label: "Check the spelling", action: "check-address" }
  },
  "runtime-missing": {
    title: "Something it needs isn't installed",
    explain:
      "This server needs another free program to run, and that program isn't installed on this computer yet. Installing it takes a few minutes, and nothing else changes.",
    fix: { label: "Show me how to install it", action: "install-runtime" }
  },
  "runtime-not-running": {
    title: "Something it needs isn't running",
    explain:
      "The program this server runs inside is installed but not open right now. Open it, wait until it says it's running, then try again.",
    fix: { label: "How to start it", action: "start-runtime" }
  },
  "folder-missing": {
    title: "A folder it was given doesn't exist",
    explain:
      "One of the folders this server was set up with can't be found. It may have been renamed, moved, or be on a drive that isn't plugged in.",
    fix: { label: "Choose the folder again", action: "choose-folder" }
  },
  "secret-missing": {
    title: "A saved key is missing",
    explain:
      "This server uses a key from your locked keys, but that key isn't there any more. It may have been removed from Settings. Enter it again. The server then uses it.",
    fix: { label: "Enter the key again", action: "replace-key" }
  },
  "auth-rejected": {
    title: "The key was not accepted",
    explain:
      "The service said no to the key this server uses. The key may have been typed wrongly, expired, or been turned off on the service's website. Make a new one there and replace it here.",
    fix: { label: "Replace the key", action: "replace-key" }
  },
  "needs-sign-in": {
    title: "Sign in again",
    explain:
      "Your sign-in to this service has ended. That happens when it expires or when access is taken back on the service's website. Sign in again and the server works again.",
    fix: { label: "Sign in again", action: "sign-in" }
  },
  timeout: {
    title: "It started but never answered",
    explain:
      "The server was started, but it didn't reply in time. The first start can be slow while it downloads what it needs, so trying again often works.",
    fix: { label: "Try again", action: "retry" }
  },
  "egress-refused": {
    title: "Your network rules don't allow this address",
    explain:
      "Your toolbox stopped this server from reaching an address that isn't on your list of allowed addresses. Your toolbox blocked it, as it should. Allow the address if you trust it.",
    fix: { label: "Allow it", action: "allow-address" }
  },
  network: {
    title: "It could not be reached",
    explain:
      "Nothing answered at this server's address. The address may be mistyped, the service may be down, or this computer may be offline.",
    fix: { label: "Check the address", action: "check-address" }
  },
  tls: {
    title: "Its security certificate could not be checked",
    explain:
      "The server's address answered, but its security certificate could not be confirmed, so your toolbox didn't connect, to keep you safe. This can mean the address is wrong, or that something on your network is in the way. Check the address, or ask whoever runs the server."
  },
  exited: {
    title: "It started and then stopped",
    explain:
      "The server began to run and then quit on its own. Often a setting it needs is missing or wrong. The details show the last thing it said before it stopped.",
    fix: { label: "Show details", action: "show-details" }
  },
  "not-mcp": {
    title: "That address isn't an MCP server",
    explain:
      "Something answered at this address, but it isn't an MCP server. Check that you copied the server's own address from its instructions, not the website's.",
    fix: { label: "Check the address", action: "check-address" }
  },
  "sse-only": {
    title: "This server uses an older connection type",
    explain:
      "This server only offers an older way of connecting that your toolbox can't protect safely. Look in its instructions for a newer address, or ask its maker for one."
  },
  unknown: {
    title: "Something went wrong",
    explain: "The server didn't start, and the reason wasn't one we recognise. The details show what it said, which helps if you ask for support.",
    fix: { label: "Show details", action: "show-details" }
  }
};

/** Plain names for the runtimes a problem's `detail.runtime` can name. */
const RUNTIME_NAMES: Record<string, string> = {
  node: "Node.js",
  npx: "Node.js",
  uv: "uv",
  uvx: "uv",
  docker: "Docker Desktop",
  python: "Python",
  python3: "Python",
  git: "Git"
};

/** The install-steps entry for a runtime named in a problem, if there is one. */
export function runtimeFor(name: string | undefined): Runtime | null {
  if (!name) return null;
  const n = name.toLowerCase();
  if (n === "node" || n === "npx" || n === "npm") return "node";
  if (n === "uv" || n === "uvx") return "uv";
  if (n === "docker") return "docker";
  if (n === "python" || n === "python3" || n === "pip") return "python";
  if (n === "git") return "git";
  return null;
}

/**
 * The words for one actual problem, with its details filled in: "Node.js isn't
 * installed" rather than "something it needs". Falls back to the general
 * words for anything the detail doesn't name.
 */
export interface ProblemContext {
  /** No sign-in was ever saved for this server (Test it before the first sign-in). */
  firstSignIn?: boolean;
  /** The app on this computer that provides this server (a catalog entry such as Figma's desktop app). */
  desktopApp?: string;
  /** The setup has a folder to choose; without one, "Choose the folder again" would do nothing. */
  hasFolderField?: boolean;
}

/** Hosts that mean "this computer". */
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i;

export function problemWords(problem: Pick<UpstreamProblem, "code" | "detail"> & { message?: string }, context: ProblemContext = {}): ProblemWords {
  const base = PROBLEM[problem.code] ?? PROBLEM.unknown;
  const d = problem.detail ?? {};
  const runtime = d.runtime ? (RUNTIME_NAMES[d.runtime.toLowerCase()] ?? d.runtime) : null;
  switch (problem.code) {
    case "runtime-missing":
      if (!runtime) return base;
      return {
        ...base,
        title: `${runtime} isn't installed`,
        explain: `This server needs ${runtime} to run, and it isn't installed on this computer yet. It's free, installing it takes a few minutes, and nothing else changes.`,
        fix: { label: `Show me how to install ${runtime}`, action: "install-runtime" }
      };
    case "runtime-not-running":
      if (!runtime) return base;
      return {
        ...base,
        title: `${runtime} isn't running`,
        explain: `${runtime} is installed but not open right now. Open it, wait until it says it's running, then try again.`,
        fix: { label: `How to start ${runtime}`, action: "start-runtime" }
      };
    case "command-not-found": {
      if (runtime) {
        return {
          ...base,
          explain: `This server is started with ${runtime}, and ${runtime} couldn't be found on this computer. It may not be installed, or an update may have moved it.`,
          fix: { label: "Check my computer", action: "install-runtime" }
        };
      }
      const program = d.command ? (d.command.split(/[\\/]/).pop() ?? d.command) : null;
      if (!program) return base;
      return {
        ...base,
        title: `“${program}” isn't on this computer`,
        explain: `This server starts a program called **${program}**, and this computer doesn't have it. Check the server's instructions for how to install it, or check its spelling.`
      };
    }
    case "needs-sign-in":
      if (context.firstSignIn || /no sign-in saved|never signed in/i.test(problem.message ?? "")) {
        return {
          title: "This service asks you to sign in",
          explain: "This server needs you to sign in with your account on its website before it can be used. Your password stays with the service; the sign-in is kept in your locked keys on this computer only.",
          fix: { label: "Sign in", action: "sign-in" }
        };
      }
      return base;
    case "folder-missing": {
      const words = d.path
        ? { ...base, explain: `The folder ${d.path} can't be found. It may have been renamed, moved, or be on a drive that isn't plugged in.` }
        : base;
      return context.hasFolderField === false ? { ...words, fix: { label: "Change its settings", action: "check-address" } } : words;
    }
    case "egress-refused":
      if (!d.host) return base;
      return {
        ...base,
        title: `${d.host} isn't on your allowed addresses`,
        explain: `Your toolbox stopped this server from reaching ${d.host}, because it isn't on your list of allowed addresses. Your toolbox blocked it, as it should. Allow it if you trust it.`,
        fix: { label: `Allow ${d.host}`, action: "allow-address" }
      };
    case "network":
      if (context.desktopApp) {
        return {
          title: `${context.desktopApp} isn't open`,
          explain: `This server is part of the ${context.desktopApp} app on this computer, and nothing answered${d.host ? ` at ${d.host}` : ""}. Open the app, make sure its MCP server is turned on (the steps above show where), then try again.`,
          fix: { label: "Try again", action: "retry" }
        };
      }
      if (!d.host) return base;
      if (LOCAL_HOST.test(d.host)) {
        return {
          title: "Nothing answered on this computer",
          explain: `Nothing answered at ${d.host}, which is on this computer. The program or app that provides this server may not be open, or may use another address.`,
          fix: { label: "Try again", action: "retry" }
        };
      }
      return { ...base, explain: `Nothing answered at ${d.host}. The address may be mistyped, the service may be down, or this computer may be offline.` };
    case "tls":
      if (!d.host) return base;
      return {
        ...base,
        explain: `${d.host} answered, but its security certificate could not be confirmed, so your toolbox didn't connect, to keep you safe. The address may be wrong, or something on your network may be in the way.`
      };
    default:
      return base;
  }
}

/* ---------------------------------------------------------------- install */

export type Os = "darwin" | "win32" | "linux";
export interface InstallStep {
  text: string;
  link?: { label: string; url: string };
  /** One line to copy with a Copy button, for the rare step that has no installer to click. */
  copy?: string;
}

export interface InstallSteps {
  name: string;
  why: string;
  /** Per OS: "darwin" | "win32" | "linux". */
  steps: Record<Os, InstallStep[]>;
  /** For a runtime that is installed but has to be open (Docker), per OS. */
  start?: Record<Os, string>;
}

export const OS_LABEL: Record<Os, string> = { darwin: "Mac", win32: "Windows", linux: "Linux" };

/** The OS a doctor `platform` string means; anything unusual is treated like Linux. */
export function osOf(platform: string | undefined): Os {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

/** The last step on every list, so nobody is left wondering whether it worked. */
export const AFTER_INSTALL =
  "After installing, come back here and press **Check again**. If a server still can't find it, quit your AI app completely and open it again.";

const after: InstallStep = { text: AFTER_INSTALL };

const NODE = { label: "Open the Node.js download page", url: "https://nodejs.org/en/download" };
const UV = { label: "Open uv's install page", url: "https://docs.astral.sh/uv/getting-started/installation/" };
/** uv's official standalone installer for macOS, as its install page gives it. */
export const UV_MAC_LINE = "curl -LsSf https://astral.sh/uv/install.sh | sh";
const DOCKER = { label: "Open the Docker Desktop page", url: "https://www.docker.com/products/docker-desktop/" };
const DOCKER_ENGINE = { label: "Docker Engine for Linux", url: "https://docs.docker.com/engine/install/" };
const PYTHON = { label: "Open the Python download page", url: "https://www.python.org/downloads/" };
const GIT = { label: "Open the Git download page", url: "https://git-scm.com/install/" };

export const INSTALL: Record<Runtime, InstallSteps> = {
  node: {
    name: "Node.js",
    why: "Many servers are built with it and need it to run. It's free and widely used.",
    steps: {
      darwin: [
        { text: "Open the Node.js download page and choose the **LTS** version's macOS installer (the .pkg file).", link: NODE },
        { text: "Open the downloaded file and follow the steps. The defaults are fine." },
        { text: "If you already use Homebrew, you can instead run `brew install node` in Terminal." },
        after
      ],
      win32: [
        { text: "Open the Node.js download page and choose the **LTS** version's Windows installer (the .msi file).", link: NODE },
        { text: "Open the downloaded file and follow the steps. The defaults are fine." },
        { text: "Or, in PowerShell, run `winget install OpenJS.NodeJS.LTS`." },
        after
      ],
      linux: [
        { text: "Install it with your package manager: `sudo apt install nodejs npm` on Ubuntu or Debian, `sudo dnf install nodejs` on Fedora." },
        { text: "If that version is old, the Node.js download page has an up-to-date one.", link: NODE },
        after
      ]
    }
  },
  uv: {
    name: "uv",
    why: "Runs servers written in Python, such as Git, Fetch, Time and Postgres. You only need it for those. It brings its own Python, so you don't need to install that too.",
    steps: {
      // uv has no installer to double-click on a Mac. Its own one-line
      // installer is the easiest honest route, so every click is spelled out.
      darwin: [
        { text: "Press **Copy** to copy this line. It is uv's own installer, from its makers.", copy: UV_MAC_LINE },
        { text: "Open **Terminal**: press **Command** and **Space** together, type **Terminal**, then press **Return**." },
        { text: "Click inside the Terminal window, press **Command** and **V** together to paste the line, then press **Return**." },
        { text: "Wait a few seconds until it finishes and a new line appears. Then you can close Terminal." },
        { text: "If you'd rather read uv's own instructions first, open its install page.", link: UV },
        after
      ],
      win32: [
        { text: "In PowerShell, run `winget install --id=astral-sh.uv -e`." },
        { text: "Or open uv's install page and follow the Windows steps.", link: UV },
        after
      ],
      linux: [
        { text: "Open uv's install page and follow the Linux steps. It's one line to paste into a terminal.", link: UV },
        { text: "Some systems also offer it as a package, for example `sudo pacman -S uv` on Arch." },
        after
      ]
    }
  },
  docker: {
    name: "Docker Desktop",
    why: "Runs servers that come packaged as a ready-made container. Only a few servers need it.",
    steps: {
      darwin: [
        { text: "Open the Docker Desktop page and download it for Mac. Pick **Apple silicon** or **Intel chip** to match your Mac (Apple menu → About This Mac).", link: DOCKER },
        { text: "Open the downloaded file, drag Docker into Applications, then open it once and accept its terms." },
        { text: "If you use Homebrew, you can instead run `brew install --cask docker`." },
        after
      ],
      win32: [
        { text: "Open the Docker Desktop page and download it for Windows.", link: DOCKER },
        { text: "Run the installer and keep the defaults. It may ask to restart your computer." },
        { text: "Or, in PowerShell, run `winget install -e --id Docker.DockerDesktop`." },
        after
      ],
      linux: [
        { text: "Install Docker Desktop for Linux from the Docker Desktop page, or install Docker Engine with your package manager.", link: DOCKER },
        { text: "Docker's own guide covers each Linux system step by step.", link: DOCKER_ENGINE },
        after
      ]
    },
    start: {
      darwin: "Open Docker from your Applications folder and wait until the whale icon in the menu bar stops moving. Then press **Check again**.",
      win32: "Open Docker Desktop from the Start menu and wait until it says it's running. Then press **Check again**.",
      linux: "Open Docker Desktop, or start Docker Engine with `sudo systemctl start docker`. Then press **Check again**."
    }
  },
  python: {
    name: "Python",
    why: "A few servers are written in Python and run with it directly. Most Python servers use uv instead, so you may not need this.",
    steps: {
      darwin: [
        { text: "Open the Python download page and download the latest macOS installer.", link: PYTHON },
        { text: "Open the downloaded file and follow the steps." },
        { text: "If you use Homebrew, you can instead run `brew install python` in Terminal." },
        after
      ],
      win32: [
        { text: "Open the Python download page and download the latest Windows installer.", link: PYTHON },
        { text: "On the installer's first screen, tick **Add python.exe to PATH**, then choose **Install Now**." },
        { text: "Or, in PowerShell, run `winget install Python.Python.3.13`." },
        after
      ],
      linux: [
        { text: "Python is usually already installed. If not, run `sudo apt install python3` on Ubuntu or Debian, or `sudo dnf install python3` on Fedora." },
        { text: "Newer versions are on the Python download page.", link: PYTHON },
        after
      ]
    }
  },
  git: {
    name: "Git",
    why: "Lets the Git server read the history of your code projects. Only that server needs it.",
    steps: {
      darwin: [
        { text: "Open the Git download page and follow the macOS steps. Your Mac may also offer to install it for you the first time something needs it.", link: GIT },
        { text: "If you use Homebrew, you can instead run `brew install git` in Terminal." },
        after
      ],
      win32: [
        { text: "Open the Git download page and download Git for Windows.", link: GIT },
        { text: "Run the installer. The defaults are fine." },
        { text: "Or, in PowerShell, run `winget install --id Git.Git -e`." },
        after
      ],
      linux: [
        { text: "Install it with your package manager: `sudo apt install git` on Ubuntu or Debian, `sudo dnf install git` on Fedora." },
        { text: "The Git download page lists the command for other systems.", link: GIT },
        after
      ]
    }
  }
};

/** The order the machine check lists runtimes in: most-needed first. */
export const RUNTIME_ORDER: readonly Runtime[] = ["node", "uv", "docker", "python", "git"];
