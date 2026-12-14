/*
 * File: licenseHandler.test.js
 * Project: steam-idler
 * Created Date: 2026-12-14 12:00:00
 * Author: tomandesMSH
 *
 * Last Modified: 2026-12-14 14:00:00
 * Modified By: tomandesMSH
 *
 * Copyright (c) 2026 3urobeat <https://github.com/3urobeat>
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.
 * You should have received a copy of the GNU General Public License along with this program. If not, see <https://www.gnu.org/licenses/>.
 */


// Offline tests for licenseHandler. Steam is mocked, no account or network access is needed. Run with: npm test

/* eslint-disable camelcase */ // Steam Store API responses use snake_case

const { test, beforeEach, mock } = require("node:test");
const assert                     = require("node:assert");
const EventEmitter               = require("events");
const { HttpClient }             = require("@doctormckay/stdlib/http");

global.logger = () => {}; // Silence the logger which idler.js usually provides

mock.timers.enable({ apis: ["setTimeout"] }); // Skip the delays between requests

const licenseHandler = require("../src/helpers/licenseHandler.js");


/**
 * Creates a fake SteamUser client
 * @param {object} opts Behavior of the fake client
 * @param {Array<number>} opts.owned AppIDs the account owns. Licenses that get granted are added to it.
 * @param {Array<number>} opts.freeOnDemand AppIDs requestFreeLicense() grants
 * @returns {EventEmitter} Object behaving like a logged in SteamUser instance
 */
function fakeClient({ owned = [], freeOnDemand = [] } = {}) {
    const client = new EventEmitter();

    client.steamID = "76561198000000000";
    client.owned   = [...owned];

    client.getUserOwnedApps = (steamID, options, callback) => {
        callback(null, { apps: client.owned.filter((e) => options.filterAppids.includes(e)).map((e) => ({ appid: e })) });
    };

    client.requestFreeLicense = (appIDs, callback) => {
        const granted = appIDs.filter((e) => freeOnDemand.includes(e));
        client.owned.push(...granted);
        callback(null, [], granted);
    };

    client.webLogOn = () => setImmediate(() => client.emit("webSession", "csrf123", ["steamLoginSecure=abc"]));

    return client;
}


/**
 * Replaces HttpClient.prototype.request with a fake Steam Store
 * @param {object} client The fake client whose `owned` list gets updated when a license is added
 * @param {object} store Maps appID -> appdetails package_groups
 * @param {object} subToApp Maps subID -> appID granted by that sub
 * @returns {Array<object>} List of all requests made
 */
function fakeStore(client, store, subToApp) {
    const requests = [];

    mock.method(HttpClient.prototype, "request", async function(options) {
        requests.push(options);

        if (options.url == "https://store.steampowered.com/api/appdetails") {
            const appID = options.queryString.appids;
            if (!store[appID]) return { statusCode: 200, jsonBody: { [appID]: { success: false } } };

            const data = Array.isArray(store[appID]) ? { package_groups: store[appID] } : store[appID];

            return { statusCode: 200, jsonBody: { [appID]: { success: true, data: data } } };
        }

        const match = options.url.match(/freelicense\/addfreelicense\/(\d+)$/);
        if (match) {
            assert.strictEqual(options.urlEncodedForm.sessionid, "csrf123");
            assert.ok(this.cookieJar.getCookieHeaderForUrl(options.url).includes("steamLoginSecure=abc"));

            const appID = subToApp[match[1]];
            if (appID) client.owned.push(appID);

            return { statusCode: 200, headers: {} };
        }

        return { statusCode: 404, headers: {} };
    });

    return requests;
}


/**
 * Runs a promise while advancing the mocked timers until it settles
 * @param {Promise} promise The promise to run
 * @returns {Promise} The settled promise
 */
async function run(promise) {
    let done = false;
    promise.finally(() => (done = true)).catch(() => {});

    while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        mock.timers.tick(5000);
    }

    return promise;
}


beforeEach(() => mock.restoreAll());


test("free-on-demand licenses do not touch the Steam Store", async () => {
    const client   = fakeClient({ freeOnDemand: [440] });
    const requests = fakeStore(client, {}, {});

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, [440]));

    assert.deepStrictEqual(missing, []);
    assert.strictEqual(requests.length, 0);
});


test("promotional licenses are registered through the Steam Store (#35)", async () => {
    const client   = fakeClient();
    const requests = fakeStore(client, {
        2218460: [{ subs: [{ packageid: 1000, is_free_license: true, price_in_cents_with_discount: 0 }, { packageid: 1001, is_free_license: false, price_in_cents_with_discount: 1999 }] }]
    }, { 1000: 2218460 });

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, [2218460]));

    assert.deepStrictEqual(missing, []);
    assert.ok(requests.some((e) => e.url.endsWith("/addfreelicense/1000")));
    assert.ok(!requests.some((e) => e.url.endsWith("/addfreelicense/1001")), "paid sub must not be requested");
});


test("mixed free-on-demand and promotional licenses", async () => {
    const client = fakeClient({ freeOnDemand: [440] });
    fakeStore(client, { 645630: [{ subs: [{ packageid: 2000, is_free_license: true }] }] }, { 2000: 645630 });

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, ["440", 645630]));

    assert.deepStrictEqual(missing, []);
});


test("free apps without package groups use their packages list (e.g. demos)", async () => {
    const client   = fakeClient();
    const requests = fakeStore(client, { 1234560: { is_free: true, packages: [4000], package_groups: [] } }, { 4000: 1234560 });

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, [1234560]));

    assert.deepStrictEqual(missing, []);
    assert.ok(requests.some((e) => e.url.endsWith("/addfreelicense/4000")));
});


test("apps which are not free are reported as still missing", async () => {
    const client = fakeClient();
    fakeStore(client, { 730: [{ subs: [{ packageid: 3000, is_free_license: false, price_in_cents_with_discount: 1499 }] }] }, {});

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, [730, 999999]));

    assert.deepStrictEqual(missing, [730, 999999]);
});


test("a failing web session does not throw", async () => {
    const client = fakeClient();
    client.webLogOn = () => {}; // Never emits webSession
    fakeStore(client, {}, {});

    const missing = await run(licenseHandler.requestMissingLicenses(client, "acc", null, [2218460]));

    assert.deepStrictEqual(missing, [2218460]);
});


test("webLogOn() throwing does not leave a listener behind", async () => {
    const client = fakeClient();
    client.webLogOn = () => {
        throw new Error("Cannot log onto steamcommunity.com without first being connected to Steam network");
    };

    await assert.rejects(licenseHandler.getWebSession(client, licenseHandler.createStoreClient()), /first being connected/);
    assert.strictEqual(client.listenerCount("webSession"), 0);
});


test("store redirect to login is treated as an error", async () => {
    const storeClient = licenseHandler.createStoreClient();
    mock.method(storeClient, "request", async () => ({ statusCode: 302, headers: { location: "https://store.steampowered.com/login/" } }));

    await assert.rejects(licenseHandler.addFreeLicense(storeClient, "csrf", 1), /web session is probably invalid/);
});
