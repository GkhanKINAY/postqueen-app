export interface ShortLinking {
  shortLinkDomain: string;
  linksStatistics(
    links: string[]
  ): Promise<{ short: string; original: string; clicks: string }[]>;
  convertLinkToShortLink(id: string, link: string): Promise<string>;
}
