import { assert } from 'chai';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { CamelLauncherDownloader, DirectoryRemoval, LauncherExtraction, LauncherNotFoundError } from '../../services/CamelLauncherDownloader';
import { FileDownload, HttpStatusError } from '../../utils/Download';
import { isRedHatBuild } from '../../utils/Version';

suite('CamelLauncherDownloader Tests', () => {
	let downloader: CamelLauncherDownloader;
	let testStoragePath: string;

	setup(() => {
		// Create a temporary storage path for testing
		testStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoto-launcher-storage-'));
		// Pass undefined for context and use custom storage dir
		downloader = new CamelLauncherDownloader(undefined, testStoragePath);
	});

	teardown(() => {
		// Cleanup test storage
		if (fs.existsSync(testStoragePath)) {
			fs.rmSync(testStoragePath, { recursive: true, force: true });
		}
	});

	test('Should get storage directory', () => {
		const storageDir = downloader.getStorageDirectory();

		assert.equal(storageDir, testStoragePath);
	});

	test('Should create storage directory if it does not exist', () => {
		const newStoragePath = path.join(testStoragePath, 'new-test-storage');

		const newDownloader = new CamelLauncherDownloader(undefined, newStoragePath);

		// Storage path should be created
		assert.isTrue(fs.existsSync(newStoragePath));
		assert.equal(newDownloader.getStorageDirectory(), newStoragePath);
	});

	test('Should return cached JAR path if launcher already exists', async () => {
		const version = '4.18.0';
		const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);

		// Create the directory structure with JAR
		fs.mkdirSync(launcherDir, { recursive: true });

		// Create JAR file
		const jarPath = path.join(launcherDir, `camel-launcher-${version}.jar`);
		fs.writeFileSync(jarPath, 'fake jar content');

		// Should return cached JAR path without downloading
		const result = await downloader.ensureLauncher(version);

		assert.equal(result, jarPath);
	});

	test('Should find launcher JAR in directory', async () => {
		const version = '4.18.0';
		const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);

		// Create the directory structure
		fs.mkdirSync(launcherDir, { recursive: true });

		// Create JAR file
		const jarPath = path.join(launcherDir, `camel-launcher-${version}.jar`);
		fs.writeFileSync(jarPath, 'fake jar content');

		// Should find the JAR
		const result = await downloader.ensureLauncher(version);

		assert.equal(result, jarPath);
		assert.isTrue(fs.existsSync(result));
	});

	test('Should handle missing launcher directory gracefully', async () => {
		const version = '999.999.999';
		const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);

		// Ensure directory doesn't exist
		if (fs.existsSync(launcherDir)) {
			fs.rmSync(launcherDir, { recursive: true, force: true });
		}

		// Inject a download that answers HTTP 404 without hitting the network
		const notFoundDownload: FileDownload = (url) => Promise.reject(new HttpStatusError(404, url));
		const notFoundDownloader = new CamelLauncherDownloader(undefined, testStoragePath, notFoundDownload);

		try {
			await notFoundDownloader.ensureLauncher(version);
			assert.fail('Should have thrown an error');
		} catch (error) {
			assert.instanceOf(error, LauncherNotFoundError);
			assert.include(error.message, 'is not available');
			// the hint comes before the URL, so a collapsed notification shows it
			assert.match(error.message, /set "kaoto\.executor\.type" to "jbang"\. Attempted URL: /);
		}
	});

	test('Should download the launcher JAR from Maven Central into the storage', async () => {
		const version = '4.18.0';
		const requestedUrls: string[] = [];
		const download: FileDownload = async (url, targetPath) => {
			requestedUrls.push(url);
			await fs.promises.writeFile(targetPath, 'downloaded jar content');
		};
		const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);

		const result = await new CamelLauncherDownloader(undefined, testStoragePath, download).ensureLauncher(version);

		assert.equal(result, path.join(launcherDir, `camel-launcher-${version}.jar`));
		assert.equal(fs.readFileSync(result, 'utf8'), 'downloaded jar content');
		assert.deepEqual(requestedUrls, [`https://repo1.maven.org/maven2/org/apache/camel/camel-launcher/${version}/camel-launcher-${version}.jar`]);
		assert.deepEqual(fs.readdirSync(launcherDir), [`camel-launcher-${version}.jar`]);
	});

	test('Should download a RedHat build from the RedHat Maven repository', async () => {
		const version = '4.14.2.redhat-00006';
		const requestedUrls: string[] = [];
		const download: FileDownload = async (url, targetPath) => {
			requestedUrls.push(url);
			await fs.promises.writeFile(targetPath, 'downloaded jar content');
		};

		await new CamelLauncherDownloader(undefined, testStoragePath, download).ensureLauncher(version);

		assert.deepEqual(requestedUrls, [`https://maven.repository.redhat.com/ga/org/apache/camel/camel-launcher/${version}/camel-launcher-${version}.jar`]);
	});

	test('Should keep no partial JAR when the download fails', async () => {
		const version = '4.18.0';
		const failingDownload: FileDownload = async (_url, targetPath) => {
			await fs.promises.writeFile(targetPath, 'partial content');
			throw new Error('No data for 60 seconds');
		};
		const failingDownloader = new CamelLauncherDownloader(undefined, testStoragePath, failingDownload);

		try {
			await failingDownloader.ensureLauncher(version);
			assert.fail('Should have thrown an error');
		} catch (error) {
			assert.notInstanceOf(error, LauncherNotFoundError);
			assert.include((error as Error).message, `Failed to download Camel Launcher ${version}`);
			assert.include((error as Error).message, 'No data for 60 seconds');
		}
		assert.isEmpty(fs.readdirSync(path.join(testStoragePath, `camel-launcher-${version}`)));
	});

	test('Should return JAR path directly', async () => {
		const version = '4.18.0';
		const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);
		fs.mkdirSync(launcherDir, { recursive: true });

		// Create JAR file
		const jarPath = path.join(launcherDir, `camel-launcher-${version}.jar`);
		fs.writeFileSync(jarPath, 'fake jar content');

		const result = await downloader.ensureLauncher(version);

		// Should return JAR path directly (not wrapper script)
		assert.equal(result, jarPath);
		assert.isTrue(result.endsWith('.jar'));
	});

	test('Should detect RedHat build versions', () => {
		assert.isTrue(isRedHatBuild('4.14.2.redhat-00006'));
		assert.isTrue(isRedHatBuild('4.14.2.redhat-00019'));
		assert.isFalse(isRedHatBuild('4.18.0'));
		assert.isFalse(isRedHatBuild('4.14.5'));
	});

	suite('Extracted launcher', () => {
		const affectedVersion = '4.22.1.redhat-00021';

		function writeLauncherJar(version: string): string {
			const launcherDir = path.join(testStoragePath, `camel-launcher-${version}`);
			fs.mkdirSync(launcherDir, { recursive: true });
			const jarPath = path.join(launcherDir, `camel-launcher-${version}.jar`);
			fs.writeFileSync(jarPath, 'launcher jar content');
			return jarPath;
		}

		function getExtractedJarPath(version: string): string {
			return path.join(testStoragePath, `camel-launcher-${version}`, 'extracted', `camel-launcher-${version}.jar`);
		}

		/** Writes what `java -Djarmode=tools -jar <jar> extract` writes: a thin jar named like the launcher jar, and lib/ */
		const fakeJarModeExtraction: LauncherExtraction = async (launcherJarPath, destinationDir) => {
			await fs.promises.mkdir(path.join(destinationDir, 'lib'), { recursive: true });
			await fs.promises.writeFile(path.join(destinationDir, path.basename(launcherJarPath)), 'thin jar content');
			await fs.promises.writeFile(path.join(destinationDir, 'lib', 'citrus-api-5.0.0.jar'), 'library content');
		};

		const failIfCalled: LauncherExtraction = () => Promise.reject(new Error('The launcher should not be extracted'));
		const failIfDownloaded: FileDownload = () => Promise.reject(new Error('The launcher should not be downloaded'));

		test('Should extract a launcher that an earlier Kaoto version downloaded, and run the extracted jar', async () => {
			const launcherJarPath = writeLauncherJar(affectedVersion);
			const extractedLaunchers: string[] = [];
			const extract: LauncherExtraction = async (jarPath, destinationDir) => {
				extractedLaunchers.push(jarPath);
				await fakeJarModeExtraction(jarPath, destinationDir);
			};

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, extract).ensureLauncher(affectedVersion);

			assert.equal(result, getExtractedJarPath(affectedVersion));
			assert.deepEqual(extractedLaunchers, [launcherJarPath]);
			assert.isTrue(fs.existsSync(launcherJarPath), 'the launcher jar is kept');
			assert.isTrue(fs.existsSync(path.join(path.dirname(result), 'lib', 'citrus-api-5.0.0.jar')));
		});

		test('Should reuse the extracted launcher without extracting it again', async () => {
			writeLauncherJar(affectedVersion);
			await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, fakeJarModeExtraction).ensureLauncher(affectedVersion);

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, failIfCalled).ensureLauncher(affectedVersion);

			assert.equal(result, getExtractedJarPath(affectedVersion));
		});

		test('Should download and then extract a launcher that is not in the storage yet', async () => {
			const download: FileDownload = async (_url, targetPath) => {
				await fs.promises.writeFile(targetPath, 'downloaded jar content');
			};

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, download, fakeJarModeExtraction).ensureLauncher(affectedVersion);

			assert.equal(result, getExtractedJarPath(affectedVersion));
		});

		test('Should run the launcher jar of a version that needs no extraction', async () => {
			const launcherJarPath = writeLauncherJar('4.24.0');

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, failIfCalled).ensureLauncher('4.24.0');

			assert.equal(result, launcherJarPath);
		});

		test('Should run the launcher jar and keep no partial extraction when the extraction fails', async () => {
			const launcherJarPath = writeLauncherJar(affectedVersion);
			const failingExtraction: LauncherExtraction = async (jarPath, destinationDir) => {
				await fakeJarModeExtraction(jarPath, destinationDir);
				throw new Error('No space left on device');
			};

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, failingExtraction).ensureLauncher(affectedVersion);

			assert.equal(result, launcherJarPath);
			assert.deepEqual(fs.readdirSync(path.dirname(launcherJarPath)), [path.basename(launcherJarPath)]);
		});

		test('Should run the launcher jar when the extraction writes no launcher jar', async () => {
			const launcherJarPath = writeLauncherJar(affectedVersion);
			const extractionWithoutJar: LauncherExtraction = async (_jarPath, destinationDir) => {
				await fs.promises.mkdir(path.join(destinationDir, 'lib'), { recursive: true });
			};

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, extractionWithoutJar).ensureLauncher(
				affectedVersion,
			);

			assert.equal(result, launcherJarPath);
			assert.deepEqual(fs.readdirSync(path.dirname(launcherJarPath)), [path.basename(launcherJarPath)]);
		});

		test('Should extract again when an earlier extraction left a folder without the launcher jar', async () => {
			writeLauncherJar(affectedVersion);
			const extractedDir = path.dirname(getExtractedJarPath(affectedVersion));
			fs.mkdirSync(path.join(extractedDir, 'lib'), { recursive: true });

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, fakeJarModeExtraction).ensureLauncher(
				affectedVersion,
			);

			assert.equal(result, getExtractedJarPath(affectedVersion));
			assert.isTrue(fs.existsSync(result));
		});

		test('Should keep the launcher that another window extracted while this one was extracting', async () => {
			const launcherJarPath = writeLauncherJar(affectedVersion);
			const extractedDir = path.dirname(getExtractedJarPath(affectedVersion));
			const fileOfOtherWindow = path.join(extractedDir, 'lib', 'other-window.jar');
			const extractionWhileAnotherWindowFinishes: LauncherExtraction = async (jarPath, destinationDir) => {
				await fakeJarModeExtraction(jarPath, extractedDir);
				await fs.promises.writeFile(fileOfOtherWindow, 'in use by the other window');
				await fakeJarModeExtraction(jarPath, destinationDir);
			};

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, extractionWhileAnotherWindowFinishes).ensureLauncher(
				affectedVersion,
			);

			assert.equal(result, getExtractedJarPath(affectedVersion));
			assert.isTrue(fs.existsSync(fileOfOtherWindow), 'the extraction of the other window is kept');
			assert.sameMembers(fs.readdirSync(path.dirname(launcherJarPath)), [path.basename(launcherJarPath), 'extracted']);
		});

		/** Fails like `fs.rm` does on Windows when a process holds a file of the folder open */
		const failingRemoval: DirectoryRemoval = (dir) =>
			Promise.reject(Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${dir}'`), { code: 'EBUSY' }));

		test('Should run the launcher jar when the extraction fails and its temporary folder cannot be removed', async () => {
			const launcherJarPath = writeLauncherJar(affectedVersion);
			const failingExtraction: LauncherExtraction = () => Promise.reject(new Error('No space left on device'));

			const result = await new CamelLauncherDownloader(undefined, testStoragePath, failIfDownloaded, failingExtraction, failingRemoval).ensureLauncher(
				affectedVersion,
			);

			assert.equal(result, launcherJarPath);
		});

		test('Should run the launcher that another window extracted when the temporary folder cannot be removed', async () => {
			writeLauncherJar(affectedVersion);
			const extractedDir = path.dirname(getExtractedJarPath(affectedVersion));
			const extractionWhileAnotherWindowFinishes: LauncherExtraction = async (jarPath, destinationDir) => {
				await fakeJarModeExtraction(jarPath, extractedDir);
				await fakeJarModeExtraction(jarPath, destinationDir);
			};

			const result = await new CamelLauncherDownloader(
				undefined,
				testStoragePath,
				failIfDownloaded,
				extractionWhileAnotherWindowFinishes,
				failingRemoval,
			).ensureLauncher(affectedVersion);

			assert.equal(result, getExtractedJarPath(affectedVersion));
		});
	});

	test('Should use RedHat Maven repository for RedHat builds', () => {
		// Access private method through any cast for testing
		const downloaderAny = downloader as any;

		const redhatUrl = downloaderAny.getMavenBaseUrl('4.14.2.redhat-00006');
		const communityUrl = downloaderAny.getMavenBaseUrl('4.18.0');

		assert.include(redhatUrl, 'maven.repository.redhat.com');
		assert.include(communityUrl, 'repo1.maven.org');
	});
});
