import "@earendil-works/pi-coding-agent";

declare module "@earendil-works/pi-coding-agent" {
	export type FooterStatusPlacement = "row" | "inline";

	export interface ExtensionStatusOptions {
		placement?: FooterStatusPlacement;
	}

	export interface ExtensionUIContext {
		setStatus(key: string, text: string | undefined, options?: ExtensionStatusOptions): void;
	}
}
