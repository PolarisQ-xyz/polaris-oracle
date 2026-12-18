import { isValidStellarAddress } from './stellar-address';

describe('isValidStellarAddress', () => {
  it('accepts a valid C... contract address', () => {
    expect(
      isValidStellarAddress(
        'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      ),
    ).toBe(true);
  });

  it('accepts a valid G... account address', () => {
    expect(
      isValidStellarAddress(
        'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      ),
    ).toBe(true);
  });

  it('accepts a valid M... muxed account address', () => {
    expect(
      isValidStellarAddress(
        'MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB2KM',
      ),
    ).toBe(true);
  });

  it('rejects an S... secret seed', () => {
    expect(
      isValidStellarAddress(
        'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      ),
    ).toBe(false);
  });

  it('rejects an address with a bad checksum', () => {
    expect(
      isValidStellarAddress(
        'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ),
    ).toBe(false);
  });

  it('rejects an address with the wrong length', () => {
    expect(isValidStellarAddress('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(
      false,
    );
  });

  it('rejects an empty string', () => {
    expect(isValidStellarAddress('')).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(isValidStellarAddress(undefined as unknown as string)).toBe(false);
    expect(isValidStellarAddress(null as unknown as string)).toBe(false);
    expect(isValidStellarAddress(123 as unknown as string)).toBe(false);
  });
});
