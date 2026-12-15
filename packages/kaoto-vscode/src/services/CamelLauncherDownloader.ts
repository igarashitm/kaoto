import * as fs from 'fs'; // NOSONAR
import * as path from 'path'; // NOSONAR
import * as os from 'os'; // NOSONAR
import { execFile } from 'child_process'; // NOSONAR
import { promisify } from 'util'; // NOSONAR
import { ExtensionContext } from 'vscode';
import { KAOTO_EXECUTOR_TYPE_SETTING_ID } from '../constants';
import { KaotoOutputChannel } from '../extension/KaotoOutputChannel';
import { downloadFile, downloadIntoPlace, FileDownload, HttpStatusError } from '../utils/Download';
import { isLauncherAffectedByNestedJarPaths, isRedHatBuild } from '../utils/Version';

/**
 * Error thrown when Camel Launcher version is not found (404)
 */
export class LauncherNotFoundError extends Error {
	constructor(version: string, url: string) {
		super(
			`Camel Launcher ${version} is not available. This version may not exist in the repository. ` +
				`To run Camel with the selected runtime catalog, install JBang and set "${KAOTO_EXECUTOR_TYPE_SETTING_ID}" to "jbang". ` +
				`Attempted URL: ${url}`,
		);
		this.name = 'LauncherNotFoundError';
	}
}

/** Extracts a Camel Launcher fat jar into a folder: a launcher jar with the same name, and its libraries in `lib/` */
export type LauncherExtraction = (launcherJarPath: string, destinationDir: string) => Promise<void>;

const LAUNCHER_EXTRACTION_TIMEOUT_MS = 5 * 60 * 1000;

/** Removes a folder and everything in it */
export type DirectoryRemoval = (dir: string) => Promise<void>;

const removeDirectoryRecursively: DirectoryRemoval = (dir) => fs.promises.rm(dir, { recursive: true, force: true });

/** Extracts the launcher with the Spring Boot jar mode tools: `java -Djarmode=tools -jar <jar> extract --destination <dir>` */
export const extractLauncherWithJarMode: LauncherExtraction = async (launcherJarPath, destinationDir) => {
	await promisify(execFile)('java', ['-Djarmode=tools', '-jar', launcherJarPath, 'extract', '--destination', destinationDir], {
		timeout: LAUNCHER_EXTRACTION_TIMEOUT_MS,
	});
};

/**
 * Service for downloading and managing Camel Launcher JAR distributions
 */
export class CamelLauncherDownloader {
	private static readonly MAVEN_CENTRAL_BASE = 'https://repo1.maven.org/maven2/org/apache/camel/camel-launcher';
	private static readonly REDHAT_MAVEN_BASE = 'https://maven.repository.redhat.com/ga/org/apache/camel/camel-launcher';
	private readonly storageDir: string;

	constructor(
		context?: ExtensionContext,
		customStorageDir?: string,
		private readonly download: FileDownload = downloadFile,
		private readonly extract: LauncherExtraction = extractLauncherWithJarMode,
		private readonly removeDirectory: DirectoryRemoval = removeDirectoryRecursively,
	) {
		// Use custom storage dir, extension global storage, or fallback to temp
		this.storageDir = customStorageDir || context?.globalStorageUri.fsPath || path.join(os.tmpdir(), 'vscode-kaoto-camel-launcher');

		// Ensure storage directory exists
		if (!fs.existsSync(this.storageDir)) {
			fs.mkdirSync(this.storageDir, { recursive: true });
		}
	}

	/**
	 * Ensure Camel Launcher is available, downloading if necessary
	 * @param version - Camel version to download
	 * @returns Path to the camel launcher JAR file to run: the extracted launcher for a version that fails from its fat jar
	 */
	async ensureLauncher(version: string): Promise<string> {
		const launcherDir = this.getLauncherDirectory(version);
		const jarPath = path.join(launcherDir, `camel-launcher-${version}.jar`);

		if (fs.existsSync(jarPath)) {
			KaotoOutputChannel.logInfo(`Camel Launcher ${version} already available at: ${jarPath}`);
		} else {
			KaotoOutputChannel.logInfo(`Downloading Camel Launcher ${version}...`);
			await this.downloadLauncher(version, launcherDir);
		}

		if (!isLauncherAffectedByNestedJarPaths(version)) {
			return jarPath;
		}
		return this.ensureExtractedLauncher(jarPath);
	}

	/**
	 * Extracts the launcher fat jar into `extracted/` next to it, once, and returns the extracted launcher jar.
	 * The extraction goes to a temporary folder first, so an interrupted one is never used.
	 * @returns the extracted launcher jar, or the fat jar when the extraction fails
	 */
	private async ensureExtractedLauncher(launcherJarPath: string): Promise<string> {
		const launcherDir = path.dirname(launcherJarPath);
		const extractedDir = path.join(launcherDir, 'extracted');
		const extractedJarPath = path.join(extractedDir, path.basename(launcherJarPath));
		if (fs.existsSync(extractedJarPath)) {
			return extractedJarPath;
		}

		const extractionDir = path.join(launcherDir, `extracting-${process.pid}-${Date.now()}`);
		try {
			KaotoOutputChannel.logInfo(`Extracting Camel Launcher ${launcherJarPath}...`);
			await this.extract(launcherJarPath, extractionDir);
			if (!fs.existsSync(path.join(extractionDir, path.basename(launcherJarPath)))) {
				throw new Error('the extraction wrote no launcher jar');
			}
			await this.moveExtractionIntoPlace(extractionDir, extractedDir, extractedJarPath);
			KaotoOutputChannel.logInfo(`Camel Launcher extracted to: ${extractedDir}`);
			return extractedJarPath;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			KaotoOutputChannel.logWarning(`Failed to extract Camel Launcher ${launcherJarPath}, running it from the jar: ${message}`);
			await this.removeTemporaryFolder(extractionDir);
			return launcherJarPath;
		}
	}

	/**
	 * Renames a finished extraction to `extracted/`. An `extracted/` that has the launcher jar is never deleted: another
	 * window, or another call, extracted it meanwhile and may run it already. On Windows, deleting it while a JVM holds
	 * its jar open removes the libraries but not the jar, which leaves a launcher that cannot start.
	 */
	private async moveExtractionIntoPlace(extractionDir: string, extractedDir: string, extractedJarPath: string): Promise<void> {
		try {
			await fs.promises.rename(extractionDir, extractedDir);
			return;
		} catch {
			if (fs.existsSync(extractedJarPath)) {
				await this.removeTemporaryFolder(extractionDir);
				return;
			}
		}

		// An `extracted/` without the launcher jar is not a finished extraction, so nothing runs from it
		await this.removeDirectory(extractedDir);
		await fs.promises.rename(extractionDir, extractedDir);
	}

	/**
	 * Removes a temporary extraction folder. A failure only leaves a folder behind, so it is logged and does not change
	 * which launcher runs: on Windows a virus scanner or an indexer can hold one of its files open for a moment.
	 */
	private async removeTemporaryFolder(extractionDir: string): Promise<void> {
		try {
			await this.removeDirectory(extractionDir);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			KaotoOutputChannel.logWarning(`Could not remove the temporary folder ${extractionDir}: ${message}`);
		}
	}

	/**
	 * Get Maven repository base URL for the version
	 */
	private getMavenBaseUrl(version: string): string {
		return isRedHatBuild(version) ? CamelLauncherDownloader.REDHAT_MAVEN_BASE : CamelLauncherDownloader.MAVEN_CENTRAL_BASE;
	}

	/**
	 * Download Camel Launcher JAR from appropriate Maven repository
	 */
	private async downloadLauncher(version: string, targetDir: string): Promise<void> {
		const jarPath = path.join(targetDir, `camel-launcher-${version}.jar`);
		const mavenBaseUrl = this.getMavenBaseUrl(version);
		const downloadUrl = `${mavenBaseUrl}/${version}/camel-launcher-${version}.jar`;

		try {
			KaotoOutputChannel.logInfo(`Downloading JAR from: ${downloadUrl}`);
			await downloadIntoPlace(this.download, downloadUrl, jarPath);
			KaotoOutputChannel.logInfo(`JAR downloaded successfully to: ${jarPath}`);
		} catch (error) {
			// Handle 404 errors with a specific error type
			if (error instanceof HttpStatusError && error.statusCode === 404) {
				throw new LauncherNotFoundError(version, downloadUrl);
			}
			// For other errors, throw with details
			throw new Error(`Failed to download Camel Launcher ${version} from ${downloadUrl}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Get launcher directory for specific version
	 */
	private getLauncherDirectory(version: string): string {
		return path.join(this.storageDir, `camel-launcher-${version}`);
	}

	/**
	 * Get storage directory
	 */
	getStorageDirectory(): string {
		return this.storageDir;
	}
}
