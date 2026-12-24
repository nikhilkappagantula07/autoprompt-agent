# AutoPrompt Agent v2.1

AutoPrompt Agent is a Manifest V3 Chrome extension that sequences prompts in supported AI chat tabs. It waits for the current response to finish, then types and sends the next configured prompt. It supports per-tab configuration, prompt sequences, cycle/repeat modes, maximum rounds, stop phrases, error stops, selector teaching, diagnostics, and a keyboard shortcut.

## Supported sites

- ChatGPT (`chatgpt.com`, `chat.openai.com`)
- Claude (`claude.ai`)
- Gemini (`gemini.google.com`)
- Google AI Studio (`aistudio.google.com`)
- DeepSeek (`chat.deepseek.com`)
- Grok (`grok.com`)
- Perplexity (`www.perplexity.ai`)
- Microsoft Copilot (`copilot.microsoft.com`)

ChatGPT, Claude, and Gemini have dedicated DOM adapters in this version. Other listed sites use generic detection and may require selector teaching or may not work reliably as their interfaces change.

## Install locally

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the repository folder containing `manifest.json`.
5. Open a supported AI chat site, reload the tab, and open the extension popup.

This repository is source code for a manually loaded extension; it is not a Chrome Web Store listing.

## Use

1. Enter one or more prompts. Separate prompts with a line containing `---`.
2. Choose Cycle, Sequence, or Repeat last.
3. Set a maximum round count and delay.
4. Press **Start**. The extension waits for a response to finish before sending the next prompt.
5. Use **Pause** or the `Alt+Shift+A` shortcut to stop/pause the current tab.

The extension also includes a diagnostic panel and a teaching mode for selecting the page's stop, send, and input controls when automatic detection does not work.

## Safety and privacy notes

- This extension can automatically send prompts as the signed-in user. Review the prompt sequence before starting it; messages may consume provider quota or trigger actions in the connected AI service.
- It runs content scripts on the AI-provider pages listed in `manifest.json` and interacts with their page DOM to detect completion and send messages.
- Prompt configuration and run state are stored in Chrome extension storage. The implementation in this repository does not define a remote application backend or send prompt text to a developer-controlled server.
- The page-world network watcher observes streaming request metadata and stream activity; it does not copy response-body text into a remote service.
- The extension inspects visible response text locally for stop phrases and error messages. Its debug report includes page/DOM details, recent log lines, the host name, and a short prefix of prompts that were sent. Review a debug report before sharing it.
- Automatic retries can be imperfect when a provider's interface changes. Supervise runs, especially sequences with consequential instructions. Pause immediately if a page behaves unexpectedly.
- The extension cannot guarantee compatibility with third-party sites. Their HTML, selectors, network patterns, and terms may change without notice.

## Project status

This is an independent software project. The source demonstrates browser-extension development, DOM interaction, event-driven response detection, state management, prompt sequencing, and safety controls. It has not been represented here as a Chrome Web Store–certified or independently security-audited product.

## Repository contents

- `manifest.json` — extension permissions, host scope, scripts, and action metadata.
- `background.js` — service worker, tab lifecycle, alarms, badges, and shortcut handling.
- `content.js` — site detection, prompt sequencing, safeguards, diagnostics, and UI interaction.
- `inject.js` — page-world stream activity observer.
- `popup.html`, `popup.js` — popup interface and controls.
