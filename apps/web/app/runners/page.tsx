import ProductPage, { productMetadata } from '../_products/product-page';

export const metadata = productMetadata('runners');

export default function Page() {
  return <ProductPage slug="runners" />;
}
