import { ImageResponse } from 'next/og';

import { APP_ICON_SRC } from '@/lib/brand-mark';

export const runtime = 'edge';

export async function GET(_request: Request, { params }: { params: Promise<{ size: string }> }) {
  const requested = Number((await params).size);
  const size = requested === 512 ? 512 : 192;
  return new ImageResponse(
    // eslint-disable-next-line @next/next/no-img-element
    <img src={APP_ICON_SRC} width={size} height={size} alt="" />,
    {
      width: size,
      height: size,
      headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
    },
  );
}
