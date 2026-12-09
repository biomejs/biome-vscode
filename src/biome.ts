import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync } from "node:fs";
import { relative } from "node:path";
import {
	ConfigurationTarget,
	type Disposable,
	type FileSystemWatcher,
	RelativePattern,
	Uri,
	type WorkspaceFolder,
	window,
	workspace,
} from "vscode";
import { platformSpecificDefaultBinaryName } from "./constants";
import type Extension from "./extension";
import Locator from "./locator";
import Logger from "./logger";
import Session from "./session";
import type { State } from "./types";
import { config, debounce, fileExists } from "./utils";

type StopOptions = {
	waitForConfigurationChange?: boolean;
};

export default class Biome {
	/**
	 * Logger for this Biome instance
	 */
	public readonly logger: Logger;

	/**
	 * State of the Biome instance
	 */
	private _state: State = "starting";

	/**
	 * LSP session for this Biome instance.
	 */
	private _session: Session | undefined;

	/**
	 * The lockfile watcher for this Biome instance.
	 */
	private _lockfileWatcher: FileSystemWatcher | undefined;

	/**
	 * The configuration watcher for this Biome instance.
	 */
	private _configWatcher: Disposable | undefined;

	/**
	 * Whether the user has already been warned that the Biome binary could not
	 * be executed from the temporary location.
	 */
	private _temporaryLocationWarningShown = false;

	/**
	 * The locator responsible for finding the Biome binary to use.
	 */
	private readonly locator: Locator;

	/**
	 * LSP session for this Biome instance.
	 */
	public get session(): Session | undefined {
		return this._session;
	}

	/**
	 * Current state of the Biome instance
	 */
	public get state() {
		return this._state;
	}

	/**
	 * Sets the state of the Biome instance
	 *
	 * This setter will also trigger state change callbacks.
	 */
	public set state(value: State) {
		this._state = value;
		for (const callback of this.stateChangeCallbacks) {
			// biome-ignore lint/nursery/noFloatingPromises: intentionally not handled
			callback(value);
		}
	}

	/**
	 * The state change callbacks
	 */
	private stateChangeCallbacks: ((state: State) => void | Promise<void>)[] = [];

	/**
	 * Indicates whether Biome is enabled for this workspace folder.
	 */
	public get enabled(): boolean {
		return (
			config("enabled", { scope: this.workspaceFolder, default: true }) ?? true
		);
	}

	/**
	 * The version of Biome currently in use.
	 */
	public get version(): string | undefined {
		return this._session?.biomeVersion;
	}

	/**
	 * Whether this Biome instance is global
	 */
	public get isGlobal(): boolean {
		return !this.workspaceFolder;
	}

	/**
	 * Name of this Biome instance
	 */
	public get name(): string {
		if (this.singleFileFolder) {
			return "single-file";
		}

		if (!this.workspaceFolder) {
			return "global";
		}

		if (this.projectRoot) {
			const relativePath = relative(
				this.workspaceFolder.uri.fsPath,
				this.projectRoot.fsPath,
			).replaceAll("\\", "/");

			return `${this.workspaceFolder.name}/${relativePath}`;
		}

		return this.workspaceFolder?.name ?? "unknown";
	}

	/**
	 * The path to a temporary directory for this Biome instance
	 */
	private get tempDirectory(): Uri | undefined {
		if (!this.extension.context.storageUri || !this.workspaceFolder) {
			return undefined;
		}

		return Uri.joinPath(
			this.extension.context.storageUri,
			this.name.replaceAll("/", "__"),
		);
	}

	/**
	 * Creates a new Biome instance
	 *
	 * @param workspaceFolder The workspace folder for which to create the Biome instance.
	 */
	private constructor(
		public readonly extension: Extension,
		public readonly workspaceFolder?: WorkspaceFolder,
		public readonly singleFileFolder?: Uri,
		public readonly projectRoot?: Uri,
	) {
		this.logger = new Logger(`Biome (${this.name})`);
		this.locator = new Locator(this);
	}

	/**
	 * Creates new Biome instance for a single file.
	 *
	 * This is used when the user opens a single file in VSCode, and we need to
	 * create a Biome instance for that file.
	 *
	 * @param extension The extension instance.
	 * @param parentFolderUri The URI of the parent folder of the file.
	 */
	public static createForSingleFile(
		extension: Extension,
		parentFolderUri: Uri,
	): Biome {
		return new Biome(extension, undefined, parentFolderUri);
	}

	/**
	 * Creates a new Biome instance for a workspace folder.
	 *
	 * @param extension The extension instance.
	 * @param workspaceFolder The workspace folder for which to create the Biome instance.
	 */
	public static createForWorkspaceFolder(
		extension: Extension,
		workspaceFolder: WorkspaceFolder,
	): Biome {
		return new Biome(extension, workspaceFolder);
	}

	/**
	 * Creates a new Biome instance for a nested project root.
	 *
	 * This is used in monorepos where the workspace folder has no Biome
	 * configuration file at its root, but some of its sub-directories do.
	 *
	 * @param extension The extension instance.
	 * @param workspaceFolder The workspace folder containing the project.
	 * @param projectRoot The directory containing the project's configuration file.
	 */
	public static createForProjectRoot(
		extension: Extension,
		workspaceFolder: WorkspaceFolder,
		projectRoot: Uri,
	): Biome {
		return new Biome(extension, workspaceFolder, undefined, projectRoot);
	}

	/**
	 * Creates a new global Biome instance.
	 *
	 * @param extension The extension instance.
	 */
	public static createGlobalInstance(extension: Extension): Biome {
		return new Biome(extension, undefined, undefined);
	}

	/**
	 * Starts the Biome instance.
	 */
	public async start() {
		if (this._session && this.state !== "error") {
			return; // Avoid starting the same session multiple times.
		}

		this.listenForLockfilesChanges();
		this.listenForConfigChanges();

		if (!this.enabled) {
			this.logger.info("Biome is disabled.");
			this.state = "disabled";
			return;
		}

		this.state = "starting";
		const binary = await this.getBinary();

		if (!binary) {
			this.logger.error("Unable to find the Biome binary.");
			this.state = "error";
			return;
		}

		// Create the session
		// We pass all parameters, and the session will determine which one to use
		// based on the presence of the workspace folder and single file folder.
		this._session = new Session(
			this,
			binary,
			this.workspaceFolder,
			this.projectRoot ?? this.singleFileFolder,
		);

		try {
			await this._session?.start();
			this.logger.info("✅ Biome is ready.");
			this.state = "ready";
		} catch (error) {
			this.state = "error";
			this.logger.error(`Failed to start the session: ${error}`);
			await this.stop();
		}
	}

	/**
	 * Stops the Biome instance.
	 */
	public async stop({ waitForConfigurationChange = false }: StopOptions = {}) {
		if (waitForConfigurationChange) {
			// If we end up here following a configuration change, we need to wait
			// for the notification to be processed before we can stop the LSP session,
			// otherwise we will get an error. This is a workaround for a race condition
			// that occurs when the configuration change notification is sent while the
			// LSP session is already stopped.
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}

		await this._session?.stop();

		await this.cleanup();

		this._session = undefined;
	}

	/**
	 * Restarts the Biome instance.
	 */
	public async restart(options: StopOptions = {}) {
		this.logger.info("🔄 Restarting Biome...");
		Session.clearCache();
		await this.stop(options);
		await this.start();
	}

	/**
	 * Retrieves the path to the Biome binary
	 *
	 * This method uses the locator to find the Biome binary on the system, and
	 * if necessary copies it to a temporary location from where it will be executed
	 * to prevent locking the original binary.
	 */
	protected async getBinary(): Promise<Uri | undefined> {
		const binary = this.isGlobal
			? await this.locator.findBiomeForGlobalInstance()
			: await this.locator.findBiomeForWorkspaceFolder();

		if (!binary) {
			return undefined;
		}

		if (!this.shouldRunFromTemporaryLocation()) {
			return binary;
		}

		const temporaryBinary = await this.copyToTemporaryLocation(binary);

		if (!temporaryBinary) {
			return undefined;
		}

		// Some systems enforce policies that prevent executables from running
		// from the temporary location (e.g. anything under AppData on Windows).
		// The copy succeeds, but spawning the LSP later fails with an opaque
		// error, so we make sure the copied binary can actually be executed and
		// fall back to the original binary if it can't.
		const spawnError = this.probeBinary(temporaryBinary);

		if (!spawnError) {
			return temporaryBinary;
		}

		this.logger.warn(
			`Biome could not be started from the temporary location ${temporaryBinary.fsPath} (${spawnError.code ?? spawnError.message}). This is usually caused by a system policy that prevents running executables from that folder. Falling back to the original binary at ${binary.fsPath}. While Biome is running, the original binary may be locked by the system, which can prevent package managers from updating or removing it until Biome is stopped. Set "biome.runFromTemporaryLocation" to false to skip the temporary location entirely.`,
		);

		try {
			await this.deleteTemporaryDirectory();
		} catch (error) {
			this.logger.debug(`Failed to delete the temporary directory: ${error}`);
		}

		this.warnAboutTemporaryLocation();

		return binary;
	}

	/**
	 * Checks whether the given binary can be executed.
	 *
	 * Returns the error raised when spawning the binary, or undefined if the
	 * binary could be spawned successfully.
	 */
	protected probeBinary(binary: Uri): NodeJS.ErrnoException | undefined {
		const result = spawnSync(binary.fsPath, ["--version"], {
			timeout: 5000,
		});

		return result.error as NodeJS.ErrnoException | undefined;
	}

	/**
	 * Lets the user know that Biome could not be started from the temporary
	 * location, and offers to stop using it for this workspace folder.
	 */
	protected warnAboutTemporaryLocation(): void {
		if (this._temporaryLocationWarningShown) {
			return;
		}

		this._temporaryLocationWarningShown = true;

		const alwaysUseOriginal = "Always run original binary";
		const showLogs = "Show logs";

		// Not awaited on purpose, so the session can start while the
		// notification is displayed.
		void window
			.showWarningMessage(
				`Biome could not be started from its temporary location${this.workspaceFolder ? ` for ${this.workspaceFolder.name}` : ""}, possibly because of a system policy, so the original binary is being used instead. While Biome is running, that binary may be locked, which can prevent your package manager from updating or removing it until Biome is stopped.`,
				alwaysUseOriginal,
				showLogs,
			)
			.then(async (choice) => {
				if (choice === alwaysUseOriginal) {
					await workspace
						.getConfiguration("biome", this.workspaceFolder)
						.update(
							"runFromTemporaryLocation",
							false,
							ConfigurationTarget.WorkspaceFolder,
						);
				} else if (choice === showLogs) {
					this.logger.show();
				}
			});
	}

	/**
	 * Determines whether the Biome binary should be ran from a temporary
	 * location.
	 *
	 * On most systems, the Biome binary can be executed directly. However, on
	 * Windows, the binary will be locked by the system when it is executed,
	 * preventing users to update it while the LSP session is running.
	 *
	 * To prevent this, the binary is copied to a temporary location and
	 * executed from there, allowing the original binary to be updated
	 * without affecting the running LSP session.
	 *
	 * There are however some cases where end users may want to run the
	 * original binary directly, for example when their system's policy
	 * prevents them from executing binaries from the temporary location,
	 * so we'll provide an escape hatch in the form of a configuration
	 * setting.
	 */
	protected shouldRunFromTemporaryLocation(): boolean {
		// Never copy the binary when creating a global instance, because we assume it's
		// installed globally and already in the right place.
		if (this.isGlobal) {
			this.logger.debug(
				"The binary should not be copied to a temporary location because this is a global instance.",
			);
			return false;
		}

		const runFromTemporaryLocation = config("runFromTemporaryLocation", {
			scope: this.workspaceFolder,
			default: process.platform === "win32",
		});

		return Boolean(runFromTemporaryLocation);
	}

	/**
	 * Copies the original Biome binary to a temporary location.
	 *
	 * This method copies the original binary to a temporary location and
	 * returns the URI to the copied binary. It also ensures that the copied
	 * binary is executable.
	 */
	protected async copyToTemporaryLocation(
		originalBinary: Uri,
	): Promise<Uri | undefined> {
		try {
			const tempDirectory = this.tempDirectory;

			this.logger.debug(
				`Temporary directory for Biome: ${tempDirectory?.fsPath}`,
			);

			if (!tempDirectory) {
				return;
			}

			await workspace.fs.createDirectory(tempDirectory);

			this.logger.debug(
				`Ensured temporary directory exists: ${tempDirectory.fsPath}`,
			);

			const destination = Uri.joinPath(
				tempDirectory,
				platformSpecificDefaultBinaryName,
			);

			this.logger.debug(
				`Will copy the original binary at ${originalBinary.fsPath} to ${destination.fsPath}`,
			);

			try {
				copyFileSync(originalBinary.fsPath, destination.fsPath);

				this.logger.debug(
					`Copied the original binary to a temporary location: ${destination.fsPath}`,
				);

				chmodSync(destination.fsPath, 0o755);
			} catch (copyError) {
				// On Windows, the destination binary may be locked (EBUSY/EPERM) by
				// a Biome process from a previous session that is still running (for
				// example after a window reload). Overwriting a running executable is
				// not allowed, but a locked destination means a valid copy already
				// exists there, and Windows still allows spawning new processes from
				// it. So instead of failing — which surfaces to the user as "Unable
				// to find the Biome binary" — reuse the existing copy.
				const code = (copyError as NodeJS.ErrnoException).code;

				if (
					(code === "EBUSY" || code === "EPERM") &&
					(await fileExists(destination))
				) {
					this.logger.warn(
						`Could not refresh the temporary Biome binary (${code}: locked by a running instance). Reusing the existing copy at ${destination.fsPath}.`,
					);
					return destination;
				}

				throw copyError;
			}

			return destination;
		} catch (error) {
			this.logger.error(
				`Failed to copy the Biome binary to a temporary location: ${error}`,
			);
			await this.cleanup();
			return undefined;
		}
	}

	/**
	 * Listens for changes to common lockfiles in the workspace folder
	 *
	 * This method will register a listener for changes to common lockfiles in the
	 * workspace folder. This is useful for reloading the Biome instance when
	 * dependencies are updated.
	 */
	protected listenForLockfilesChanges() {
		// If we're a global instance, we don't have a workspace folder to watch
		// for changes, so we don't need to do anything.
		if (!this.workspaceFolder) {
			return;
		}

		if (this._lockfileWatcher) {
			return;
		}

		this._lockfileWatcher = workspace.createFileSystemWatcher(
			new RelativePattern(
				this.workspaceFolder,
				"{package-lock.json,yarn.lock,bun.lockb,bun.lock,pnpm-lock.yaml}",
			),
		);

		this._lockfileWatcher.onDidChange(
			debounce((event) => {
				this.logger.info(`🔒 Lockfile "${event.fsPath}" changed.`);
				// biome-ignore lint/nursery/noFloatingPromises: intentionally left
				this.restart();
			}),
		);

		this._lockfileWatcher.onDidCreate(
			debounce((event) => {
				this.logger.info(`🔒 Lockfile "${event.fsPath}" created.`);
				// biome-ignore lint/nursery/noFloatingPromises: intentionally left
				this.restart();
			}),
		);

		this._lockfileWatcher.onDidDelete(
			debounce((event) => {
				this.logger.info(`🔒 Lockfile "${event.fsPath}" deleted.`);
				// biome-ignore lint/nursery/noFloatingPromises: intentionally left
				this.restart();
			}),
		);

		this.logger.info("🔒 Started listening for lockfile changes.");

		// Register the watcher in the extension context's subscriptions
		// to ensure it is disposed of when the extension is deactivated.
		this.extension.context.subscriptions.push(this._lockfileWatcher);
	}

	protected listenForConfigChanges() {
		if (!this._configWatcher) {
			this._configWatcher = workspace.onDidChangeConfiguration(
				// biome-ignore lint/nursery/noMisusedPromises: this probably needs better handling
				debounce(async (event) => {
					if (event.affectsConfiguration("biome", this.workspaceFolder)) {
						this.logger.info("⚙️ Configuration changed.");
						await this.restart({ waitForConfigurationChange: true });
					}
				}, 1000),
			);
		}
		this.logger.info("⚙️ Started listening for extension settings changes.");
		this.extension.context.subscriptions.push(this._configWatcher);
	}

	/**
	 * Cleans up the temporary directory.
	 */
	protected async cleanup(): Promise<void> {
		// Dispose of the config watcher
		this._configWatcher?.dispose();
		this._configWatcher = undefined;

		// Dispose of the lockfile watcher
		this._lockfileWatcher?.dispose();
		this._lockfileWatcher = undefined;

		// Nothing to cleanup if we're a global instance
		if (this.isGlobal) {
			return;
		}

		if (!this.shouldRunFromTemporaryLocation()) {
			return;
		}

		await this.deleteTemporaryDirectory();
	}

	/**
	 * Deletes the temporary directory, if any.
	 */
	protected async deleteTemporaryDirectory(): Promise<void> {
		if (!this.tempDirectory) {
			return;
		}

		this.logger.debug("🧹 Cleaning up temporary directory.");

		await workspace.fs.delete(this.tempDirectory, {
			recursive: true,
			useTrash: false,
		});

		this.logger.debug("🧹 Temporary directory has been cleaned up.");
	}

	/**
	 * Registers a callback to be called when the state of the Biome instance changes.
	 */
	public onStateChange(callback: (state: State) => void | Promise<void>): void {
		this.stateChangeCallbacks.push(callback);
	}
}
