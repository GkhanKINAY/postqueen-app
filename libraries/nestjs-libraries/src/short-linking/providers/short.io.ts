import { ShortLinking } from '@gitroom/nestjs-libraries/short-linking/short-linking.interface';

const options = {
  headers: {
    Authorization: `Bearer ${process.env.SHORT_IO_SECRET_KEY}`,
    'Content-Type': 'application/json',
  },
};

// The account's own domain: Short.io makes links only on a domain added to
// the account, and every link call names it
// (https://developers.short.io/reference/post_links.md; the account's domains:
// https://developers.short.io/reference/get_api-domains.md).
const SHORT_IO_SHORT_LINK_DOMAIN =
  process.env.SHORT_IO_SHORT_LINK_DOMAIN || 'short.io';

export class ShortIo implements ShortLinking {
  shortLinkDomain = SHORT_IO_SHORT_LINK_DOMAIN;

  async linksStatistics(links: string[]) {
    return Promise.all(
      links.map(async (link) => {
        const url = `https://api.short.io/links/expand?domain=${
          this.shortLinkDomain
        }&path=${link.split('/').pop()}`;
        const response = await fetch(url, options).then((res) => res.json());

        const linkStatisticsUrl = `https://statistics.short.io/statistics/link/${response.id}?period=last30&tz=UTC`;

        const statResponse = await fetch(linkStatisticsUrl, options).then(
          (res) => res.json()
        );

        return {
          short: response.shortURL,
          original: response.originalURL,
          clicks: statResponse.totalClicks,
        };
      })
    );
  }

  async convertLinkToShortLink(id: string, link: string) {
    const response = await fetch(`https://api.short.io/links`, {
      ...options,
      method: 'POST',
      body: JSON.stringify({
        url: link,
        tenantId: id,
        domain: this.shortLinkDomain,
        originalURL: link,
      }),
    }).then((res) => res.json());

    return response.shortURL;
  }
}
