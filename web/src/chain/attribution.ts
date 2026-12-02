import { Attribution } from 'ox/erc8021'

/** Base Builder Code (ERC-8021) appended to every transaction, when VITE_BUILDER_CODE is set. */
const code = import.meta.env.VITE_BUILDER_CODE as string | undefined
export const DATA_SUFFIX = code ? Attribution.toDataSuffix({ codes: [code] }) : undefined
