/*
 * File: licenseHandler.js
 * Project: steam-idler
 * Created Date: 2026-12-14 12:00:00
 * Author: tomandesMSH
 *
 * Last Modified: 2026-12-14 12:00:00
 * Modified By: tomandesMSH
 *
 * Copyright (c) 2026 3urobeat <https://github.com/3urobeat>
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.
 * You should have received a copy of the GNU General Public License along with this program. If not, see <https://www.gnu.org/licenses/>.
 */


/*
    Registers missing game licenses for an account.

    Steam has two kinds of free licenses:
    - Free-on-demand licenses (free-to-play games, most demos) which can be requested over the CM using SteamUser's requestFreeLicense()
    - Promotional free licenses (games that are temporarily free to keep) which can only be added through the Steam Store website

    See: https://github.com/3urobeat/steam-idler/issues/35
*/


const { HttpClient, CookieJar, getProxyAgent } = require("@doctormckay/stdlib/http");


// Time in ms to wait between two Steam Store requests to avoid getting rate limited
const storeRequestDelay = 1500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


/**
 * Creates a HttpClient for talking to the Steam Store, using the account's proxy if one is set
 * @param {string} [proxy] The proxy URL this account uses
 * @returns {HttpClient} A new HttpClient with its own cookie jar
 */
function createStoreClient(proxy) {
    return new HttpClient({
        httpsAgent: proxy ? getProxyAgent(true, proxy) : undefined,
        cookieJar: new CookieJar(),
        defaultTimeout: 15000,
        gzip: true
    });
}


/**
 * Logs the account into the Steam web and stores the session cookies in the store client's cookie jar
 * @param {import("steam-user")} client The logged in SteamUser instance
 * @param {HttpClient} storeClient The HttpClient created by createStoreClient()
 * @param {number} [timeout] Time in ms to wait for a web session before giving up
 * @returns {Promise<string>} Resolves with the sessionid (CSRF token) once the cookies are set. Rejects on timeout.
 */
function getWebSession(client, storeClient, timeout = 30000) {
    return new Promise((resolve, reject) => {
        let timeoutHandle = null; // Assigned below, onWebSession() needs to be able to clear it

        const onWebSession = (sessionID, cookies) => {
            clearTimeout(timeoutHandle);

            cookies.forEach((e) => storeClient.cookieJar.add(e, "store.steampowered.com"));
            storeClient.cookieJar.add(`sessionid=${sessionID}`, "store.steampowered.com");

            resolve(sessionID);
        };

        timeoutHandle = setTimeout(() => {
            client.removeListener("webSession", onWebSession);
            reject(new Error("Timed out waiting for a web session"));
        }, timeout);

        client.once("webSession", onWebSession);

        try {
            client.webLogOn();
        } catch (err) { // WebLogOn() throws synchronously if the client is not logged in
            clearTimeout(timeoutHandle);
            client.removeListener("webSession", onWebSession);
            reject(err);
        }
    });
}


/**
 * Looks up the free packages (subIDs) of an app using the Steam Store appdetails API
 * @param {HttpClient} storeClient The HttpClient created by createStoreClient()
 * @param {number} appID The appID to look up
 * @returns {Promise<Array<number>>} Resolves with all subIDs of this app which are currently free. Rejects on error.
 */
async function getFreeSubIDs(storeClient, appID) {
    const res = await storeClient.request({
        method: "GET",
        url: "https://store.steampowered.com/api/appdetails",
        queryString: { appids: appID, cc: "us", l: "english" }
    });

    if (res.statusCode != 200 || !res.jsonBody) throw new Error(`Steam Store appdetails request failed with status code ${res.statusCode}`);

    const entry = res.jsonBody[appID];
    if (!entry || !entry.success || !entry.data) throw new Error(`Steam Store has no data for app ${appID}`);

    const subIDs = [];

    (entry.data.package_groups || []).forEach((group) => {
        (group.subs || []).forEach((sub) => {
            if (sub.is_free_license || sub.price_in_cents_with_discount === 0) subIDs.push(Number(sub.packageid));
        });
    });

    // Apps which are free entirely (e.g. demos without a store purchase box) only list their packages here
    if (entry.data.is_free && Array.isArray(entry.data.packages)) {
        entry.data.packages.forEach((e) => subIDs.push(Number(e)));
    }

    return [...new Set(subIDs)];
}


/**
 * Adds a free (promotional) license to the account through the Steam Store, like clicking "Add to Account" on the store page
 * @param {HttpClient} storeClient The HttpClient created by createStoreClient(), with cookies set by getWebSession()
 * @param {string} sessionID The sessionid returned by getWebSession()
 * @param {number} subID The subID (package) to add
 * @returns {Promise<void>} Resolves when Steam accepted the request. Rejects on error.
 */
async function addFreeLicense(storeClient, sessionID, subID) {
    const res = await storeClient.request({
        method: "POST",
        url: `https://store.steampowered.com/freelicense/addfreelicense/${subID}`,
        urlEncodedForm: { ajax: "true", sessionid: sessionID },
        followRedirects: false
    });

    // A redirect usually means our cookies were not accepted and Steam wants us to log in
    if (res.statusCode >= 300 && res.statusCode < 400) throw new Error(`Steam Store redirected to '${res.headers.location}', web session is probably invalid`);
    if (res.statusCode != 200) throw new Error(`Steam Store addfreelicense request failed with status code ${res.statusCode}`);
}


/**
 * Registers promotional free licenses for apps through the Steam Store
 * @param {import("steam-user")} client The logged in SteamUser instance
 * @param {string} accountName Name of the account, used for logging
 * @param {string} [proxy] The proxy URL this account uses
 * @param {Array<number>} appIDs The appIDs to register promotional licenses for
 * @returns {Promise<Array<number>>} Resolves with the appIDs for which Steam accepted at least one license request
 */
async function registerPromotionalLicenses(client, accountName, proxy, appIDs) {
    const storeClient = createStoreClient(proxy);
    const accepted    = [];

    let sessionID;

    try {
        sessionID = await getWebSession(client, storeClient);
    } catch (err) {
        logger("error", `[${accountName}] Failed to get a Steam Store web session, cannot register promotional licenses: ${err.message}`);
        return accepted;
    }

    for (const appID of appIDs) {
        let subIDs;

        if (appID != appIDs[0]) await sleep(storeRequestDelay);

        try {
            subIDs = await getFreeSubIDs(storeClient, appID);
        } catch (err) {
            logger("warn", `[${accountName}] Failed to look up packages of app ${appID} on the Steam Store: ${err.message}`);
            continue;
        }

        if (subIDs.length == 0) {
            logger("warn", `[${accountName}] App ${appID} has no free package on the Steam Store. Is it actually free right now?`);
            continue;
        }

        for (const subID of subIDs) {
            await sleep(storeRequestDelay);

            try {
                await addFreeLicense(storeClient, sessionID, subID);

                logger("debug", `[${accountName}] Steam Store accepted license request for sub ${subID} of app ${appID}`);
                if (!accepted.includes(appID)) accepted.push(appID);
            } catch (err) {
                logger("warn", `[${accountName}] Failed to add free license for sub ${subID} of app ${appID}: ${err.message}`);
            }
        }
    }

    return accepted;
}


/**
 * Gets which of the given appIDs are owned by the account
 * @param {import("steam-user")} client The logged in SteamUser instance
 * @param {Array<number>} appIDs The appIDs to check
 * @returns {Promise<Array<number>>} Resolves with all appIDs from `appIDs` which the account owns. Rejects on error.
 */
function getOwnedAppIDs(client, appIDs) {
    return new Promise((resolve, reject) => {
        const options = {
            includePlayedFreeGames: true,
            filterAppids: appIDs,
            includeFreeSub: false
        };

        client.getUserOwnedApps(client.steamID, options, (err, res) => {
            if (err) return reject(err);

            const owned = res.apps.map((e) => Number(e.appid));

            resolve(appIDs.filter((e) => owned.includes(Number(e))));
        });
    });
}


/**
 * Requests free-on-demand licenses over the Steam CM
 * @param {import("steam-user")} client The logged in SteamUser instance
 * @param {Array<number>} appIDs The appIDs to request licenses for
 * @returns {Promise<Array<number>>} Resolves with the appIDs Steam actually granted. Rejects on error.
 */
function requestFreeOnDemandLicenses(client, appIDs) {
    return new Promise((resolve, reject) => {
        client.requestFreeLicense(appIDs, (err, grantedPackageIds, grantedAppIds) => {
            if (err) return reject(err);

            resolve((grantedAppIds || []).map((e) => Number(e)));
        });
    });
}


/**
 * Requests all missing licenses for an account. Tries free-on-demand licenses first and falls back to the Steam Store for promotional licenses.
 * @param {import("steam-user")} client The logged in SteamUser instance
 * @param {string} accountName Name of the account, used for logging
 * @param {string} [proxy] The proxy URL this account uses
 * @param {Array<number>} appIDs The appIDs which the account is missing
 * @returns {Promise<Array<number>>} Resolves with the appIDs which are still missing afterwards
 */
async function requestMissingLicenses(client, accountName, proxy, appIDs) {
    appIDs = appIDs.map((e) => Number(e));

    // Try free-on-demand licenses first, this works for free-to-play games and most demos
    let granted = [];

    try {
        granted = await requestFreeOnDemandLicenses(client, appIDs);
    } catch (err) {
        logger("warn", `[${accountName}] Failed to request free-on-demand licenses: ${err}`);
    }

    if (granted.length > 0) logger("info", `[${accountName}] Steam granted ${granted.length} free-on-demand license(s): ${granted.join(", ")}`);

    // Everything Steam did not grant might be a promotional license which only the Steam Store can add
    const notGranted = appIDs.filter((e) => !granted.includes(e));

    if (notGranted.length > 0) {
        logger("info", `[${accountName}] Trying to register ${notGranted.length} license(s) through the Steam Store: ${notGranted.join(", ")}`);

        await registerPromotionalLicenses(client, accountName, proxy, notGranted);
    }

    // Don't trust any of the responses above, check what the account actually owns now. Steam needs a moment to process new licenses.
    await sleep(2500);

    try {
        const owned   = await getOwnedAppIDs(client, appIDs);
        const missing = appIDs.filter((e) => !owned.includes(e));

        if (missing.length == 0) logger("info", `[${accountName}] Successfully registered all ${appIDs.length} missing license(s)!`);
            else logger("warn", `[${accountName}] Registered ${appIDs.length - missing.length}/${appIDs.length} missing license(s). Still missing: ${missing.join(", ")}`);

        return missing;
    } catch (err) {
        logger("warn", `[${accountName}] Failed to verify which licenses were registered: ${err}`);
        return notGranted;
    }
}


module.exports = { getOwnedAppIDs, requestFreeOnDemandLicenses, createStoreClient, getWebSession, getFreeSubIDs, addFreeLicense, registerPromotionalLicenses, requestMissingLicenses };
