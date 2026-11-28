import ProductPage, { productMetadata } from '../_products/product-page';

export const metadata = productMetadata('browsers');

export default function Page() {
  return <ProductPage slug="browsers" />;
}
