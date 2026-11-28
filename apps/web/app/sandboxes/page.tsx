import ProductPage, { productMetadata } from '../_products/product-page';

export const metadata = productMetadata('sandboxes');

export default function Page() {
  return <ProductPage slug="sandboxes" />;
}
