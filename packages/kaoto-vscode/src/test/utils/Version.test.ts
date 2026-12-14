import { assert } from 'chai';
import { isLauncherAffectedByNestedJarPaths } from '../../utils/Version';

suite('Version - isLauncherAffectedByNestedJarPaths', () => {
	test('Should treat Red Hat builds as affected', () => {
		assert.isTrue(isLauncherAffectedByNestedJarPaths('4.22.1.redhat-00021'));
		assert.isTrue(isLauncherAffectedByNestedJarPaths('4.14.2.redhat-00006'));
	});

	test('Should treat community launchers older than 4.23.0 as affected', () => {
		assert.isTrue(isLauncherAffectedByNestedJarPaths('4.22.3'));
		assert.isTrue(isLauncherAffectedByNestedJarPaths('4.18.0'));
	});

	test('Should treat community launchers from 4.23.0 on as not affected', () => {
		assert.isFalse(isLauncherAffectedByNestedJarPaths('4.23.0'));
		assert.isFalse(isLauncherAffectedByNestedJarPaths('4.24.0'));
		assert.isFalse(isLauncherAffectedByNestedJarPaths('4.25.0-SNAPSHOT'));
	});

	test('Should treat a version it cannot read as affected', () => {
		assert.isTrue(isLauncherAffectedByNestedJarPaths('latest'));
	});
});
