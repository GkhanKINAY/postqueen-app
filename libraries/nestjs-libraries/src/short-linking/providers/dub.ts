import { ShortLinking } from '@gitroom/nestjs-libraries/short-linking/short-linking.interface';

const DUB_API_ENDPOINT = process.env.DUB_API_ENDPOINT || 'https://api.dub.co';
const DUB_SHORT_LINK_DOMAIN = process.env.DUB_SHORT_LINK_DOMAIN || 'dub.sh';

const getOptions = () => ({
  headers: {
    Authorization: `Bearer ${process.env.DUB_TOKEN}`,
    'Content-Type': 'application/json',
  },
});

export class Dub implements ShortLinking {
  shortLinkDomain = DUB_SHORT_LINK_DOMAIN;

  async linksStatistics(links: string[]) {
    return Promise.all(
      links.map(async (link) => {
        const response = await (
          await fetch(
            `${DUB_API_ENDPOINT}/links/info?domain=${
              this.shortLinkDomain
            }&key=${link.split('/').pop()}`,
            getOptions()
          )
        ).json();

        return {
          short: link,
          original: response.url,
          clicks: response.clicks,
        };
      })
    );
  }

  async convertLinkToShortLink(id: string, link: string) {
    const response = await fetch(`${DUB_API_ENDPOINT}/links`, {
      ...getOptions(),
      method: 'POST',
      body: JSON.stringify({
        url: link,
        tenantId: id,
        domain: this.shortLinkDomain,
      }),
    });

    const body = await response.json();
    if (!response.ok) {
      console.error(
        `Dub short link failed (${response.status}): ${JSON.stringify(body)}`
      );
    }

    return body.shortLink;
  }
}
