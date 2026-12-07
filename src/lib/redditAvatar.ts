/**
 * Representative pool of Reddit avatars (24 pre-queried custom Snoovatars plus
 * Reddit's 8 colored default Snoos), picked deterministically by username hash.
 * Buying per-author `reddit.avatar` lookups ($0.00037 each) added ~2¢/signup
 * plus recurring spend purely for decoration; hashing into this static pool
 * keeps cards visually varied and consistent per author at $0.
 */
const REPRESENTATIVE_AVATARS: readonly string[] = [
  "https://i.redd.it/snoovatar/avatars/844c1f80-3dd6-42e5-9c6b-432481eda424-headshot.png",
  "https://i.redd.it/snoovatar/avatars/00b115bf-9fbb-4b98-ae27-b1c14663f0d8-headshot.png",
  "https://i.redd.it/snoovatar/avatars/755f90a8-7759-4e52-9bf3-f69f7295f175-headshot.png",
  "https://i.redd.it/snoovatar/avatars/1ffc54aa-06ad-4396-829f-dd60cbf2d4a8-headshot.png",
  "https://i.redd.it/snoovatar/avatars/75a7ef26-32e7-4831-bfe6-b15ca9126ca4-headshot.png",
  "https://i.redd.it/snoovatar/avatars/608d10a1-34f4-463a-ac77-43f8d2a6b42b-headshot.png",
  "https://i.redd.it/snoovatar/avatars/83124a6b-8962-43a3-9936-d89c55258737-headshot.png",
  "https://i.redd.it/snoovatar/avatars/503efe69-1b63-4d86-952f-0561965bed35-headshot.png",
  "https://i.redd.it/snoovatar/avatars/43d67380-211e-431c-b030-593eb3b972e8-headshot.png",
  "https://i.redd.it/snoovatar/avatars/3cf99679-bb13-4fbb-9544-f5e470011187-headshot.png",
  "https://i.redd.it/snoovatar/avatars/0289770a-8116-4d6f-8dd7-e7adc1ff1f78-headshot.png",
  "https://i.redd.it/snoovatar/avatars/e07db4c2-3d18-42df-a877-567e88963193-headshot.png",
  "https://i.redd.it/snoovatar/avatars/nftv2_bmZ0X2VpcDE1NToxMzdfNmFjYjhmYjgyODgwZDM5YzJiODQ0NmY4Nzc4YTE0ZDM0ZWU2Y2ZiN18xOTY3MzA_rare_ff4f44f6-51fb-46a5-8c2d-dace5ed6588f-headshot.png",
  "https://i.redd.it/snoovatar/avatars/2916dd6b-733f-45a4-a03f-53218f620f81-headshot.png",
  "https://i.redd.it/snoovatar/avatars/a6315ea1-e492-4504-b5d6-5db7cde4be26-headshot.png",
  "https://i.redd.it/snoovatar/avatars/6ace9bac-691a-4dfb-b7cc-e37c36e8f4d2-headshot.png",
  "https://i.redd.it/snoovatar/avatars/e9d2fcd5-b9d5-45d0-9919-ce647b709cbd-headshot.png",
  "https://i.redd.it/snoovatar/avatars/1485c936-8da8-4b1c-a47c-51c25702336e-headshot.png",
  "https://i.redd.it/snoovatar/avatars/f9e4f3e4-f48c-478a-8da3-66606fcc39cc-headshot.png",
  "https://i.redd.it/snoovatar/avatars/3337fd42-b139-4cc6-9a0f-ce3ad889f649-headshot.png",
  "https://i.redd.it/snoovatar/avatars/01e5e107-6755-4a45-8f51-268b58677ee0-headshot.png",
  "https://i.redd.it/snoovatar/avatars/9fddac9f-9436-421e-80e5-b7ea054e6835-headshot.png",
  "https://i.redd.it/snoovatar/avatars/33a44bef-6fe2-49d4-af24-e8223411fe97-headshot.png",
  "https://i.redd.it/snoovatar/avatars/31fd33dc-c767-438d-9a78-b8859f9d9b2a-headshot.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_0.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_1.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_2.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_3.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_4.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_5.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_6.png",
  "https://www.redditstatic.com/avatars/defaults/v2/avatar_default_7.png",
];

export function defaultRedditAvatar(name: string | null): string {
  let hash = 0;
  for (const char of (name ?? "").toLowerCase()) {
    hash = (hash * 31 + char.charCodeAt(0)) % 9973;
  }
  return REPRESENTATIVE_AVATARS[hash % REPRESENTATIVE_AVATARS.length];
}

/** The author's own picture when already stored, or a deterministic Snoovatar from the pool. */
export function redditAvatar(name: string | null, src: string | null | undefined): string {
  return src || defaultRedditAvatar(name);
}
