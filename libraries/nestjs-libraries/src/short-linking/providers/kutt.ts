import { ShortLinking } from '@gitroom/nestjs-libraries/short-linking/short-linking.interface';

const KUTT_API_ENDPOINT = process.env.KUTT_API_ENDPOINT || 'https://kutt.it/api/v2';
const KUTT_SHORT_LINK_DOMAIN = process.env.KUTT_SHORT_LINK_DOMAIN || 'kutt.it';

const getOptions = () => ({
  headers: {
    'X-API-Key': process.env.KUTT_API_KEY,
    'Content-Type': 'application/json',
  },
});

export class Kutt implements ShortLinking {
  shortLinkDomain = KUTT_SHORT_LINK_DOMAIN;

  // A link's clicks are its visit_count. The stats route takes the link's
  // uuid, which PostQueen does not keep, so the link is found by its address
  // in the list, which searches addresses
  // (https://github.com/thedevs-network/kutt/blob/main/server/handlers/links.handler.js,
  // fields in https://github.com/thedevs-network/kutt/blob/main/docs/api/api.js).
  async linksStatistics(links: string[]) {
    return Promise.all(
      links.map(async (link) => {
        const address = link.split('/').pop() || '';

        try {
          const response = await fetch(
            `${KUTT_API_ENDPOINT}/links?search=${encodeURIComponent(
              address
            )}&limit=50`,
            getOptions()
          );

          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }

          const data = await response.json();
          const found = data.data?.find(
            (item: any) => item.address === address
          );

          return {
            short: link,
            original: found?.target || '',
            clicks: String(found?.visit_count ?? 0),
          };
        } catch (error) {
          return {
            short: link,
            original: '',
            clicks: '0',
          };
        }
      })
    );
  }

  async convertLinkToShortLink(id: string, link: string) {
    try {
      const response = await fetch(`${KUTT_API_ENDPOINT}/links`, {
        ...getOptions(),
        method: 'POST',
        body: JSON.stringify({
          target: link,
          domain: this.shortLinkDomain,
          reuse: false,
        }),
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      return data.link;
    } catch (error) {
      throw new Error(`Failed to create short link: ${error}`);
    }
  }
}
