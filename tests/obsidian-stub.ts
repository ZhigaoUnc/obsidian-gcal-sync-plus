/**
 * Minimal runtime stub for the `obsidian` package, used only by Node tests.
 * Type checking still uses the real obsidian typings.
 */
export class TAbstractFile {
  path = "";
  name = "";
  parent: any = null;
}
export class TFile extends TAbstractFile {
  extension = "md";
  basename = "";
  stat = { ctime: 0, mtime: 0, size: 0 };
}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }
}
export class App {}
export class Modal {
  app: App;
  contentEl: any = {};
  constructor(app: App) {
    this.app = app;
  }
  open(): void {}
  close(): void {}
}
export class Notice {
  constructor(_message?: string, _timeout?: number) {}
}
export const Platform = { isMobile: false, isDesktop: true };
export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl is not available in unit tests");
}
export class Setting {
  settingEl: any = {};
  descEl: any = {};
  constructor(_containerEl?: unknown) {}
  setName(): this {
    return this;
  }
  setDesc(): this {
    return this;
  }
  addButton(): this {
    return this;
  }
  addText(): this {
    return this;
  }
  addTextArea(): this {
    return this;
  }
  addToggle(): this {
    return this;
  }
  addDropdown(): this {
    return this;
  }
}
