import { App, Modal } from "obsidian";

export class ConfirmModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private readonly options: {
      title: string;
      message: string;
      confirmText?: string;
      danger?: boolean;
      onConfirm: () => void | Promise<void>;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.options.title });
    contentEl.createEl("p", { text: this.options.message });

    const buttons = contentEl.createDiv({ cls: "gcal-sync-plus-modal-buttons" });
    const cancel = buttons.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
    const confirm = buttons.createEl("button", {
      text: this.options.confirmText || "Continue",
      cls: this.options.danger ? "mod-warning" : "mod-cta",
    });
    confirm.addEventListener("click", async () => {
      if (this.resolved) return;
      this.resolved = true;
      confirm.disabled = true;
      try {
        await this.options.onConfirm();
      } finally {
        this.close();
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
