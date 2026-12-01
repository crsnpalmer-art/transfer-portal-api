// The privacy policy and terms live on the website. The API's /legal/* routes
// stay because the iOS app (1.3 and 2.0) links to them; they redirect there.

const LEGAL_SITE = 'https://ncaatransferportal.app';

const LEGAL_URLS = {
    terms: `${LEGAL_SITE}/legal/terms`,
    privacy: `${LEGAL_SITE}/legal/privacy`,
};

module.exports = { LEGAL_URLS };
