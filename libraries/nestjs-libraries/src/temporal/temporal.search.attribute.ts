import {
  defineSearchAttributeKey,
  SearchAttributeType,
  type SearchAttributeKey,
} from '@temporalio/common';

export const organizationId = defineSearchAttributeKey(
  'organizationId',
  SearchAttributeType.TEXT
);

export const postId = defineSearchAttributeKey(
  'postId',
  SearchAttributeType.TEXT
);

// A visibility query on a TEXT attribute is a full-text match: on
// Elasticsearch `organizationId="a-b-c"` also finds runs whose id only shares
// one of the hyphen-separated parts. Code that acts on the runs a query
// returns (terminating them) keeps only those whose attribute is exactly the
// value it asked for.
export const hasSearchAttribute = (
  execution: {
    typedSearchAttributes?: { get(key: SearchAttributeKey<any>): unknown };
    searchAttributes?: Record<string, unknown>;
  },
  key: typeof organizationId,
  value: string
) => {
  const typed = execution.typedSearchAttributes?.get(key);
  if (typed !== undefined && typed !== null) {
    return typed === value;
  }
  const raw = execution.searchAttributes?.[key.name];
  return Array.isArray(raw) ? raw.includes(value) : raw === value;
};
