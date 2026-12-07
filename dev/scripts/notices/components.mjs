// What the third-party notices (`../third-party-notices.mjs`) name by hand:
// code no manifest lists (fonts, styles, files a build copies beside the code,
// native code inside the Android libraries, the AppImage's libraries), and
// what the Android libraries' manifests leave out.
//
// A component:
// - `license`: its SPDX expression;
// - `source`: where its source is;
// - `notice`: the copyright lines and statements its license asks to keep;
// - `texts`: its license texts, each a standard text of `licenses/` by its
//   SPDX id, or a file by its path from `dev/` (a path holds a `/`);
// - `note`: one line on where it is in the package, or which license applies.

/** @typedef {{ name: string, version?: string, license: string, source: string, notice?: string[], texts: string[], note?: string }} Component */

/** @type {Component} */
export const DESKTOP_FONTS = {
  name: "Inter, Hanken Grotesk, and JetBrains Mono (Latin subsets)",
  license: "OFL-1.1",
  source:
    "https://github.com/rsms/inter, https://github.com/googlefonts/hanken-grotesk, https://github.com/JetBrains/JetBrainsMono",
  texts: ["apps/desktop/src/styles/fonts/OFL.txt"],
};

/** Packages of the desktop app whose output reaches the window without a module the bundle lists. */
export const DESKTOP_STYLE_PACKAGES = [
  { name: "tailwindcss", note: "Its base styles are in the window's CSS." },
];

/**
 * pdf.js's CMaps and standard fonts, which the build copies beside the page
 * (`apps/shared/vite/pdfjsAssets.mjs`). `files` are license files of the
 * `pdfjs-dist` package, which ship beside them.
 */
export const PDFJS_ASSETS = [
  {
    name: "pdf.js CMaps (Adobe CMap resources)",
    license: "BSD-3-Clause",
    source: "https://github.com/adobe-type-tools/cmap-resources",
    files: ["cmaps/LICENSE"],
    texts: [],
  },
  {
    name: "pdf.js standard fonts: Foxit",
    license: "BSD-3-Clause",
    source: "https://pdfium.googlesource.com/pdfium",
    files: ["standard_fonts/LICENSE_FOXIT"],
    texts: [],
  },
  {
    name: "pdf.js standard fonts: Liberation Sans",
    license: "GPL-2.0-only WITH the Liberation font exceptions",
    source: "https://github.com/liberationfonts/liberation-fonts",
    files: ["standard_fonts/LICENSE_LIBERATION"],
    texts: ["GPL-2.0"],
  },
];

/**
 * The WinFsp installer the Windows packages carry (`apps/electron/build/winfsp/`).
 * @type {Component}
 */
export const WINFSP = {
  name: "WinFsp installer",
  license: "GPL-3.0-only WITH the WinFsp FLOSS exception",
  source: "https://github.com/winfsp/winfsp",
  texts: ["apps/electron/build/winfsp/NOTICE.txt", "GPL-3.0"],
};

/**
 * The libraries electron-builder's AppImage toolset puts in the AppImage's
 * `usr/lib`, keyed by file name. They come with the toolset `toolset` names
 * (`build.toolsets.appimage` in `apps/electron/package.json`); the `.deb`
 * carries none of them.
 */
export const APPIMAGE = {
  toolset: "0.0.0",
  release:
    "https://github.com/electron-userland/electron-builder-binaries/releases/tag/appimage-12.0.1",
  /** @type {Record<string, Component>} */
  libraries: {
    "libappindicator.so.1": {
      name: "libappindicator",
      license: "LGPL-2.1-only OR LGPL-3.0-only",
      source: "https://launchpad.net/libappindicator",
      notice: ["Copyright 2009 Canonical Ltd."],
      texts: ["LGPL-2.1"],
      note: "Used under the LGPL 2.1, one of its two licenses.",
    },
    "libgconf-2.so.4": {
      name: "GConf",
      license: "LGPL-2.0-or-later",
      source: "https://gitlab.gnome.org/Archive/gconf",
      notice: ["Copyright (C) 1999, 2000 Red Hat Inc."],
      texts: ["LGPL-2.1"],
      note: "Used under the LGPL 2.1, a later version its license allows.",
    },
    "libindicator.so.7": {
      name: "libindicator",
      license: "GPL-3.0-only",
      source: "https://launchpad.net/libindicator",
      notice: ["Copyright 2009 Canonical Ltd."],
      texts: ["GPL-3.0"],
    },
    "libnotify.so.4": {
      name: "libnotify",
      license: "LGPL-2.1-or-later",
      source: "https://gitlab.gnome.org/GNOME/libnotify",
      notice: [
        "Copyright 2004-2006 Christian Hammond",
        "Copyright 2004-2006 Mike Hearn",
        "Copyright 2006 John Palmieri",
        "Copyright 2010 Christian Persch",
        "Copyright 2010 Red Hat, Inc",
      ],
      texts: ["LGPL-2.1"],
    },
    "libXss.so.1": {
      name: "libXScrnSaver",
      license: "MIT",
      source: "https://gitlab.freedesktop.org/xorg/lib/libxscrnsaver",
      texts: ["scripts/notices/texts/libXss.txt"],
    },
    "libXtst.so.6": {
      name: "libXtst",
      license: "MIT AND HPND",
      source: "https://gitlab.freedesktop.org/xorg/lib/libxtst",
      texts: ["scripts/notices/texts/libXtst.txt"],
    },
  },
};

/**
 * The native libraries the Android libraries carry (`jni/<abi>/<file>`), each
 * with the components its code holds besides the library's own. A library the
 * list does not name stops the script.
 * @type {Record<string, string[]>}
 */
export const ANDROID_NATIVE_LIBRARIES = {
  "libandroidx.graphics.path.so": [],
  "libc++_shared.so": ["libc++"],
  "libfbjni.so": [],
  "libgifimage.so": ["giflib"],
  "libhermes.so": [],
  "libhermestooling.so": ["folly", "glog", "double-conversion", "fmt", "boost", "fast_float"],
  "libimagepipeline.so": [],
  "libjnidispatch.so": ["libffi"],
  "libjsctooling.so": [],
  "libjsi.so": ["folly", "glog", "double-conversion", "fmt", "boost", "fast_float"],
  "libnative-filters.so": [],
  "libnative-imagetranscoder.so": ["libjpeg-turbo"],
  "libreactnative.so": ["folly", "glog", "double-conversion", "fmt", "boost", "fast_float"],
  "libstatic-webp.so": ["libwebp"],
};

/**
 * The components inside those native libraries. `versionKey` names the
 * version React Native builds it with, in its `gradle/libs.versions.toml`.
 * @type {Record<string, Component & { versionKey?: string }>}
 */
export const ANDROID_NATIVE_COMPONENTS = {
  boost: {
    name: "Boost",
    versionKey: "boost",
    license: "BSL-1.0",
    source: "https://www.boost.org",
    texts: ["BSL-1.0"],
  },
  "double-conversion": {
    name: "double-conversion",
    versionKey: "doubleconversion",
    license: "BSD-3-Clause",
    source: "https://github.com/google/double-conversion",
    notice: ["Copyright 2006-2011, the V8 project authors. All rights reserved."],
    texts: ["BSD-3-Clause"],
  },
  fast_float: {
    name: "fast_float",
    versionKey: "fastFloat",
    license: "Apache-2.0 OR MIT OR BSL-1.0",
    source: "https://github.com/fastfloat/fast_float",
    notice: ["Copyright (c) 2021 The fast_float authors"],
    texts: ["MIT"],
    note: "Used under the MIT license, one of its three licenses.",
  },
  fmt: {
    name: "{fmt}",
    versionKey: "fmt",
    license: "MIT",
    source: "https://github.com/fmtlib/fmt",
    notice: ["Copyright (c) 2012 - present, Victor Zverovich and {fmt} contributors"],
    texts: ["MIT"],
  },
  folly: {
    name: "Folly",
    versionKey: "folly",
    license: "Apache-2.0",
    source: "https://github.com/facebook/folly",
    notice: ["Copyright (c) Meta Platforms, Inc. and affiliates."],
    texts: ["Apache-2.0"],
  },
  giflib: {
    name: "giflib",
    license: "MIT",
    source: "https://sourceforge.net/projects/giflib/",
    notice: ["The GIFLIB distribution is Copyright (c) 1997 Eric S. Raymond"],
    texts: ["MIT"],
  },
  glog: {
    name: "glog",
    versionKey: "glog",
    license: "BSD-3-Clause",
    source: "https://github.com/google/glog",
    notice: ["Copyright (c) 2008, Google Inc. All rights reserved."],
    texts: ["BSD-3-Clause"],
  },
  "libc++": {
    name: "LLVM libc++ (from the Android NDK)",
    license: "Apache-2.0 WITH LLVM-exception",
    source: "https://github.com/llvm/llvm-project/tree/main/libcxx",
    texts: ["Apache-2.0", "LLVM-exception"],
  },
  libffi: {
    name: "libffi",
    license: "MIT",
    source: "https://github.com/libffi/libffi",
    notice: ["Copyright (c) 1996-2022 Anthony Green, Red Hat, Inc and others."],
    texts: ["MIT"],
  },
  "libjpeg-turbo": {
    name: "libjpeg-turbo",
    license: "IJG AND BSD-3-Clause AND Zlib",
    source: "https://github.com/libjpeg-turbo/libjpeg-turbo",
    notice: [
      "This software is based in part on the work of the Independent JPEG Group.",
      "Copyright (C)2009-2023 D. R. Commander. All Rights Reserved.",
      "Copyright (C)2015 Viktor Szathmáry. All Rights Reserved.",
    ],
    texts: ["IJG", "BSD-3-Clause", "Zlib"],
  },
  libwebp: {
    name: "libwebp",
    license: "BSD-3-Clause",
    source: "https://chromium.googlesource.com/webm/libwebp",
    notice: ["Copyright (c) 2010, Google Inc. All rights reserved."],
    texts: ["BSD-3-Clause"],
  },
};

/** The Gradle projects of the app that are Upriv's own; every other one is an npm package. */
export const OWN_GRADLE_PROJECTS = [":app", ":upriv-core"];

/** The license names of the Android libraries' POMs, lower-cased, as SPDX ids. */
export const POM_LICENSE_NAMES = {
  "apache 2.0": "Apache-2.0",
  "apache license, version 2.0": "Apache-2.0",
  "apache-2": "Apache-2.0",
  "apache-2.0": "Apache-2.0",
  "lgpl-2.1-or-later": "LGPL-2.1-or-later",
  mit: "MIT",
  "mit license": "MIT",
  "the apache license, version 2.0": "Apache-2.0",
  "the apache software license, version 2.0": "Apache-2.0",
};

/**
 * What an Android library's POM and archive leave out, by `group:name` or by
 * group: the license when the POM names none or several, the copyright lines
 * of a license that asks to keep them, the text chosen among several
 * licenses, and the source when the POM names none.
 * @type {Record<string, { license?: string, notice?: string[], texts?: string[], note?: string, source?: string }>}
 */
export const MAVEN_OVERRIDES = {
  "androidx.databinding:viewbinding": {
    source: "https://android.googlesource.com/platform/frameworks/data-binding",
  },
  "com.facebook.fresco": { notice: ["Copyright (c) Meta Platforms, Inc. and affiliates."] },
  "com.facebook.infer.annotation": { notice: ["Copyright (c) Facebook, Inc. and its affiliates."] },
  "com.facebook.react": { notice: ["Copyright (c) Meta Platforms, Inc. and affiliates."] },
  "com.facebook.yoga": { notice: ["Copyright (c) Meta Platforms, Inc. and affiliates."] },
  "com.parse.bolts:bolts-tasks": {
    license: "BSD-3-Clause",
    notice: ["Copyright (c) 2013-present, Facebook, Inc. All rights reserved."],
  },
  "net.java.dev.jna:jna": {
    license: "LGPL-2.1-or-later OR Apache-2.0",
    texts: ["Apache-2.0"],
    note: "Used under the Apache License 2.0, one of its two licenses.",
  },
};
