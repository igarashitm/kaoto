/**
 * Copyright 2025 Red Hat, Inc. and/or its affiliates.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *        http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { compare, validate } from 'compare-versions';

export function normalizeVersionForSemver(version: string): string {
	return version.replace(/\.redhat-\d+$/, '');
}

export function isRedHatBuild(version: string): boolean {
	return version.includes('.redhat-');
}

/** The first community Camel Launcher that bundles Citrus 5.0.2 or later. */
const FIRST_LAUNCHER_WITHOUT_NESTED_JAR_PATH_ISSUES = '4.23.0';

/**
 * Whether the Camel Launcher of this version fails on Windows when it runs from its Spring Boot fat jar.
 * Up to 4.22.x, and in the Red Hat builds, the launcher bundles Citrus 5.0.0, which turns the `nested:` URL of its own
 * jar into a file path, so `camel test` fails with an InvalidPathException
 * (https://github.com/citrusframework/citrus/issues/1725). An extracted launcher has plain `file:` URLs instead.
 * The Red Hat builds of these versions also do not register their bundled plugins, so a command such as
 * `kubernetes export --cluster-type=openshift` fails with an unknown option until the plugin is added.
 * A version that cannot be read is treated as affected, since an extracted launcher works for any version.
 */
export function isLauncherAffectedByNestedJarPaths(version: string): boolean {
	if (isRedHatBuild(version) || !validate(version)) {
		return true;
	}
	return compare(version, FIRST_LAUNCHER_WITHOUT_NESTED_JAR_PATH_ISSUES, '<');
}
