import MediaStudio from './media'
import type { StudioProps } from '../types'
export default function VideoStudio(props: StudioProps) { return <MediaStudio {...props} kind="video" /> }
