import ProductPage, { productMetadata } from '../_products/product-page';

export const metadata = productMetadata('inference');

export default function Page() {
  return <ProductPage slug="inference" />;
}
